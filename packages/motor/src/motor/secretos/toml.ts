/**
 * Lector de TOML acotado al subconjunto que usa el archivo de reglas de gitleaks:
 * comentarios `#`, tablas `[a]` y arreglos de tablas `[[a]]` / `[[a.b]]`, pares
 * `clave = valor` con cadenas literales ('...' y '''...'''), cadenas básicas
 * ("..." con escapes), números, booleanos y arreglos (multilínea, coma final).
 *
 * No es un lector de TOML general: ante cualquier sintaxis fuera de ese
 * subconjunto lanza un error con la línea, en vez de adivinar. El motor no tiene
 * dependencias, por eso no se usa un paquete de npm.
 */

export type ValorToml = string | number | boolean | ValorToml[] | TablaToml;
export interface TablaToml {
  [clave: string]: ValorToml;
}

export function leerToml(entrada: string): TablaToml {
  // TOML admite CRLF como salto de línea. El módulo embebido siempre es LF, pero
  // una copia sacada con core.autocrlf (Windows) no debe cambiar lo que se lee:
  // sin esto, `'''` seguido de CRLF dejaría un \r al inicio de la cadena.
  const texto = entrada.includes('\r\n') ? entrada.replace(/\r\n/g, '\n') : entrada;
  const raiz: TablaToml = {};
  let actual: TablaToml = raiz;
  let i = 0;
  const n = texto.length;

  // La línea se calcula sólo para el mensaje de error (contarla al avanzar cuesta ~10 ms por carga).
  const error = (msg: string): never => {
    throw new Error(`toml: ${msg} (línea ${texto.slice(0, i).split('\n').length})`);
  };
  const avanzar = (k = 1) => {
    i += k;
  };
  const saltarBlancos = (conSaltos: boolean) => {
    while (i < n) {
      const c = texto[i];
      if (c === ' ' || c === '\t' || c === '\r' || (conSaltos && c === '\n')) avanzar();
      else if (c === '#') {
        while (i < n && texto[i] !== '\n') avanzar();
      } else break;
    }
  };
  const finDeLinea = () => {
    saltarBlancos(false);
    if (i < n && texto[i] !== '\n') error(`texto inesperado: ${JSON.stringify(texto.slice(i, i + 20))}`);
  };

  const leerClave = (): string[] => {
    const partes: string[] = [];
    for (;;) {
      saltarBlancos(false);
      const m = /^[A-Za-z0-9_-]+/.exec(texto.slice(i, i + 200));
      if (m) {
        partes.push(m[0]);
        avanzar(m[0].length);
      } else if (texto[i] === '"' || texto[i] === "'") {
        partes.push(leerCadena());
      } else error('clave inválida');
      saltarBlancos(false);
      if (texto[i] === '.') {
        avanzar();
        continue;
      }
      return partes;
    }
  };

  const leerCadena = (): string => {
    if (texto.startsWith("'''", i)) {
      avanzar(3);
      if (texto[i] === '\n') avanzar(); // TOML: se recorta el primer salto
      const fin = texto.indexOf("'''", i);
      if (fin < 0) error("cadena ''' sin cerrar");
      const valor = texto.slice(i, fin);
      avanzar(fin - i + 3);
      return valor;
    }
    if (texto[i] === "'") {
      avanzar();
      const fin = texto.indexOf("'", i);
      const salto = texto.indexOf('\n', i);
      if (fin < 0 || (salto >= 0 && salto < fin)) error("cadena ' sin cerrar");
      const valor = texto.slice(i, fin);
      avanzar(fin - i + 1);
      return valor;
    }
    if (texto.startsWith('"""', i)) error('cadenas básicas multilínea no soportadas');
    if (texto[i] === '"') {
      avanzar();
      let valor = '';
      while (i < n && texto[i] !== '"') {
        const c = texto[i];
        if (c === '\n') error('cadena " sin cerrar');
        if (c === '\\') {
          const e = texto[i + 1];
          const simples: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
          if (e in simples) {
            valor += simples[e];
            avanzar(2);
          } else if (e === 'u' || e === 'U') {
            const largo = e === 'u' ? 4 : 8;
            const hex = texto.slice(i + 2, i + 2 + largo);
            if (!new RegExp(`^[0-9A-Fa-f]{${largo}}$`).test(hex)) error('escape \\u inválido');
            valor += String.fromCodePoint(Number.parseInt(hex, 16));
            avanzar(2 + largo);
          } else error(`escape inválido \\${e}`);
        } else {
          valor += c;
          avanzar();
        }
      }
      if (texto[i] !== '"') error('cadena " sin cerrar');
      avanzar();
      return valor;
    }
    return error('se esperaba una cadena');
  };

  const leerValor = (): ValorToml => {
    saltarBlancos(false);
    const c = texto[i];
    if (c === "'" || c === '"') return leerCadena();
    if (c === '[') {
      avanzar();
      const lista: ValorToml[] = [];
      for (;;) {
        saltarBlancos(true);
        if (texto[i] === ']') {
          avanzar();
          return lista;
        }
        lista.push(leerValor());
        saltarBlancos(true);
        if (texto[i] === ',') {
          avanzar();
          continue;
        }
        if (texto[i] === ']') {
          avanzar();
          return lista;
        }
        error('se esperaba , o ] en el arreglo');
      }
    }
    const m = /^(?:true|false|[+-]?\d+(?:\.\d+)?)/.exec(texto.slice(i, i + 40));
    if (!m) return error(`valor no soportado: ${JSON.stringify(texto.slice(i, i + 20))}`);
    avanzar(m[0].length);
    if (m[0] === 'true') return true;
    if (m[0] === 'false') return false;
    return Number(m[0]);
  };

  const esTabla = (v: ValorToml | undefined): v is TablaToml => typeof v === 'object' && v !== null && !Array.isArray(v);

  /** Baja por una ruta de claves: en un arreglo de tablas se usa el último elemento. */
  const bajar = (partes: string[]): TablaToml => {
    let t = raiz;
    for (const p of partes) {
      const v = t[p];
      if (v === undefined) {
        const nueva: TablaToml = {};
        t[p] = nueva;
        t = nueva;
      } else if (Array.isArray(v)) {
        const ultimo = v[v.length - 1];
        if (!esTabla(ultimo)) error(`'${p}' no es un arreglo de tablas`);
        t = ultimo as TablaToml;
      } else if (esTabla(v)) t = v;
      else error(`'${p}' ya es un valor`);
    }
    return t;
  };

  while (i < n) {
    saltarBlancos(true);
    if (i >= n) break;
    if (texto.startsWith('[[', i)) {
      avanzar(2);
      const partes = leerClave();
      if (!texto.startsWith(']]', i)) error('se esperaba ]]');
      avanzar(2);
      finDeLinea();
      const padre = bajar(partes.slice(0, -1));
      const nombre = partes[partes.length - 1];
      const existente = padre[nombre];
      if (existente !== undefined && !Array.isArray(existente)) error(`'${nombre}' no es un arreglo de tablas`);
      const lista = (existente as ValorToml[] | undefined) ?? [];
      const nueva: TablaToml = {};
      lista.push(nueva);
      padre[nombre] = lista;
      actual = nueva;
      continue;
    }
    if (texto[i] === '[') {
      avanzar();
      const partes = leerClave();
      if (texto[i] !== ']') error('se esperaba ]');
      avanzar();
      finDeLinea();
      actual = bajar(partes);
      continue;
    }
    const partes = leerClave();
    if (texto[i] !== '=') error('se esperaba =');
    avanzar();
    const valor = leerValor();
    finDeLinea();
    let t = actual;
    for (const p of partes.slice(0, -1)) {
      const v = t[p];
      if (v === undefined) {
        const nueva: TablaToml = {};
        t[p] = nueva;
        t = nueva;
      } else if (esTabla(v)) t = v;
      else error(`'${p}' ya es un valor`);
    }
    const clave = partes[partes.length - 1];
    if (clave in t) error(`clave repetida '${clave}'`);
    t[clave] = valor;
  }
  return raiz;
}
