import fs from 'node:fs';
import { readStdinSync } from '@remand/hook-claude/io';
import { procesarEventoCursor, instalarCursor, desinstalarCursor, type AlcanceCursor } from '@remand/hook-cursor';
import { procesarEventoCodex, instalarCodex, desinstalarCodex, type AlcanceCodex } from '@remand/hook-codex';

/**
 * Subcomandos de la CLI para los adaptadores de Cursor y Codex:
 *   remand hook cursor|codex            (lo llama el agente; evento por stdin)
 *   remand install cursor|codex [...]   (idempotente, con respaldo)
 *   remand uninstall cursor|codex [...]
 */

// Cursor manda el archivo entero en beforeReadFile: el límite del adaptador es más alto que el de `pre`.
const MAX_ENTRADA = 64 * 1024 * 1024;

function escribir(fd: 1 | 2, texto: string): void {
  if (!texto) return;
  fs.writeSync(fd, texto);
}

export function ejecutarHookAdaptador(agente: string | undefined): never {
  let raw = '';
  try {
    raw = readStdinSync(MAX_ENTRADA);
  } catch (error) {
    raw = ''; // el adaptador lo trata como entrada inválida → deny
    void error;
  }
  if (agente === 'cursor' || agente === 'codex') {
    const r = agente === 'cursor' ? procesarEventoCursor(raw) : procesarEventoCodex(raw);
    try {
      escribir(1, r.stdout);
    } catch {
      // Sin poder escribir la respuesta, sólo queda el código de salida: deny.
      process.exit(2);
    }
    try {
      escribir(2, r.stderr);
    } catch {
      /* el código de salida manda */
    }
    process.exit(r.exitCode);
  }
  try {
    escribir(2, `remand hook: agente desconocido '${agente ?? ''}' (use cursor o codex)\n`);
  } catch {
    /* nada */
  }
  process.exit(2);
}

function valor(args: string[], ...flags: string[]): string | undefined {
  for (const f of flags) {
    const i = args.indexOf(f);
    if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('-')) return args[i + 1];
  }
  return undefined;
}

function alcance(args: string[], porDefecto: 'proyecto' | 'usuario'): 'proyecto' | 'usuario' | 'sistema' {
  if (args.includes('--sistema') || args.includes('--system')) return 'sistema';
  if (args.includes('--usuario') || args.includes('--user') || args.includes('--global')) return 'usuario';
  if (args.includes('--proyecto') || args.includes('--project')) return 'proyecto';
  return porDefecto;
}

export function ejecutarInstalarAdaptador(agente: 'cursor' | 'codex', args: string[], quitar: boolean): never {
  const out = (t: string) => escribir(1, t);
  try {
    const archivo = valor(args, '--archivo', '--file', '--settings');
    const simular = args.includes('--print') || args.includes('--simular');
    if (agente === 'cursor') {
      const o = { alcance: alcance(args, 'proyecto') as AlcanceCursor, archivo, simular };
      if (quitar) {
        const r = desinstalarCursor(o);
        out(`${r.escrito ? `quitado de ${r.archivo} (${r.quitadas} entrada(s))` : `no había entradas de Remand en ${r.archivo}`}\n`);
        if (r.respaldo) out(`  copia anterior: ${r.respaldo}\n`);
        process.exit(0);
      }
      const r = instalarCursor(o);
      if (simular) {
        out(`${JSON.stringify({ archivo: r.archivo, config: r.config }, null, 2)}\n`);
        process.exit(0);
      }
      out(`${r.escrito ? 'instalado' : 'ya estaba instalado (sin cambios)'}: ${r.archivo}\n`);
      if (r.respaldo) out(`  copia anterior: ${r.respaldo}\n`);
      out(`  eventos: ${r.eventos.join(', ')} (failClosed: true)\n  comando: ${r.comando}\n`);
      out('Cursor recarga hooks.json solo; si no aparece en Customize → Hooks, reinicialo.\n');
      process.exit(0);
    }
    const o = { alcance: alcance(args, 'usuario') as AlcanceCodex, archivo, simular };
    if (quitar) {
      const r = desinstalarCodex(o);
      out(`${r.escrito ? `quitado de ${r.archivo} (${r.quitadas} grupo(s))` : `no había entradas de Remand en ${r.archivo}`}\n`);
      if (r.respaldo) out(`  copia anterior: ${r.respaldo}\n`);
      process.exit(0);
    }
    const r = instalarCodex(o);
    if (simular) {
      out(`${JSON.stringify({ archivo: r.archivo, config: r.config, avisos: r.avisos }, null, 2)}\n`);
      process.exit(0);
    }
    out(`${r.escrito ? 'instalado' : 'ya estaba instalado (sin cambios)'}: ${r.archivo}\n`);
    if (r.respaldo) out(`  copia anterior: ${r.respaldo}\n`);
    out(`  evento: PreToolUse (todas las herramientas)\n  comando: ${r.comando}\n`);
    for (const a of r.avisos) out(`AVISO: ${a}\n`);
    process.exit(0);
  } catch (error) {
    escribir(2, `remand ${quitar ? 'uninstall' : 'install'} ${agente} falló: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
