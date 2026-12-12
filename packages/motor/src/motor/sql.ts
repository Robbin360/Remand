/**
 * SQL destructivo, venga de donde venga: `psql -c`, `sqlite3 db '...'`, un
 * archivo .sql, o un literal dentro de `python -c`, un heredoc o un script.
 *
 * No es un parser de SQL: separa sentencias por `;`, quita comentarios y mira
 * cómo empieza cada una. Sólo cuenta como destructivo lo que pierde datos:
 *   DROP TABLE/DATABASE/SCHEMA/COLLECTION, TRUNCATE,
 *   DELETE sin WHERE (o con WHERE trivial: 1=1, TRUE), UPDATE sin WHERE.
 * DELETE con WHERE se registra (log). Un DELETE cuyo nombre de tabla no está
 * en el literal (se arma con concatenación) es opaco.
 */
import fs from 'node:fs';

export type TipoSql = 'destruye' | 'filtrado' | 'dinamico';

export interface HallazgoSql {
  tipo: TipoSql;
  /** La sentencia recortada, para el motivo. */
  sentencia: string;
}

/** Tamaño máximo de un archivo .sql que se lee para revisarlo. */
export const MAX_SQL_BYTES = 256 * 1024;

const WHERE_TRIVIAL = /\bWHERE\s+(?:1\s*=\s*1|'1'\s*=\s*'1'|TRUE|1|NOT\s+FALSE|1\s*<>\s*0|0\s*=\s*0)\s*$/i;

/** Cada sentencia destructiva, filtrada o dinámica que aparece en el texto. */
export function analizarSql(texto: string): HallazgoSql[] {
  if (!texto || !/\b(?:DROP|TRUNCATE|DELETE|UPDATE)\b/i.test(texto)) return [];
  const limpio = texto.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  const hallazgos: HallazgoSql[] = [];
  for (const cruda of limpio.split(';')) {
    const s = cruda.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    const corta = s.length > 120 ? `${s.slice(0, 119)}…` : s;
    if (/^DROP\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|DATABASE|SCHEMA|COLLECTION|OWNED)\b/i.test(s)) {
      // DROP TABLE de una tabla temporal recién creada no pierde datos, pero
      // no se puede saber desde el texto: se trata como destructivo.
      hallazgos.push({ tipo: 'destruye', sentencia: corta });
      continue;
    }
    if (/^TRUNCATE\s+TABLE\b/i.test(s) || /^TRUNCATE\s+(?:ONLY\s+)?[\w."`[\]]+(?:\s*,\s*[\w."`[\]]+)*(?:\s+(?:CASCADE|RESTRICT|RESTART IDENTITY))*$/i.test(s)) {
      hallazgos.push({ tipo: 'destruye', sentencia: corta });
      continue;
    }
    if (/^DELETE\s+FROM\b/i.test(s) || /^DELETE\s+FROM$/i.test(s)) {
      const m = /^DELETE\s+FROM\s+([^\s(;]+)(.*)$/i.exec(s);
      const tabla = m?.[1];
      const resto = m?.[2] ?? '';
      if (!tabla || /^(?:WHERE|USING|\?|%s)$/i.test(tabla)) {
        hallazgos.push({ tipo: 'dinamico', sentencia: corta });
      } else if (!/\bWHERE\b/i.test(resto) || WHERE_TRIVIAL.test(resto)) {
        hallazgos.push({ tipo: 'destruye', sentencia: corta });
      } else {
        hallazgos.push({ tipo: 'filtrado', sentencia: corta });
      }
      continue;
    }
    if (/^UPDATE\s+[\w."`[\]]+\s+SET\b/i.test(s)) {
      if (!/\bWHERE\b/i.test(s) || WHERE_TRIVIAL.test(s)) hallazgos.push({ tipo: 'destruye', sentencia: corta });
      else hallazgos.push({ tipo: 'filtrado', sentencia: corta });
    }
  }
  return hallazgos;
}

/** Contenido de un archivo .sql (u otro) si se puede leer y no es enorme. */
export function leerAcotado(ruta: string, max = MAX_SQL_BYTES): { texto?: string; problema?: string } {
  let fd: number | undefined;
  try {
    const st = fs.statSync(ruta);
    if (!st.isFile()) return { problema: 'not a regular file' };
    if (st.size > max) return { problema: `too big to review (${st.size} bytes > ${max})` };
    fd = fs.openSync(ruta, 'r');
    const buf = Buffer.alloc(Math.min(st.size, max));
    const leidos = fs.readSync(fd, buf, 0, buf.length, 0);
    const datos = buf.subarray(0, leidos);
    if (datos.includes(0)) return { problema: 'binary file' };
    return { texto: datos.toString('utf8') };
  } catch (error) {
    const codigo = (error as NodeJS.ErrnoException)?.code;
    return { problema: codigo === 'ENOENT' ? 'file not found' : `unreadable (${codigo ?? 'error'})` };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // nada
      }
    }
  }
}
