import fs from 'node:fs';
import path from 'node:path';

/**
 * Configuración de git-guard por repo: `<repo>/.remand/git-guard.json`.
 * `.remand/` es el almacén de deshacer: git lo ignora y el motor no deja que el
 * agente lo edite, así que el agente no puede desproteger `main` cambiando esto.
 */
export interface ConfigGitGuard {
  /** Ramas donde un force-push necesita confirmación humana. Globs: `*` (sin `/`) y `**`. */
  ramasProtegidas: string[];
  /** Revisar secretos reales en lo que se va a commitear (pre-commit). */
  secretos: boolean;
  /** Rutas (globs) que el chequeo de secretos ignora, p. ej. fixtures de prueba. */
  secretosIgnorar: string[];
}

export const CONFIG_POR_DEFECTO: ConfigGitGuard = {
  ramasProtegidas: ['main', 'master', 'release/*', 'release/**'],
  secretos: true,
  secretosIgnorar: [],
};

export function rutaConfig(repo: string): string {
  return path.join(repo, '.remand', 'git-guard.json');
}

export function leerConfig(repo: string): ConfigGitGuard {
  const ruta = rutaConfig(repo);
  if (!fs.existsSync(ruta)) return { ...CONFIG_POR_DEFECTO };
  let crudo: unknown;
  try {
    crudo = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  } catch {
    // Config ilegible: se usa lo más estricto (por defecto), nunca "nada protegido".
    return { ...CONFIG_POR_DEFECTO };
  }
  const c = (crudo && typeof crudo === 'object' ? crudo : {}) as Partial<ConfigGitGuard>;
  const lista = (v: unknown, def: string[]) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : def);
  return {
    ramasProtegidas: lista(c.ramasProtegidas, CONFIG_POR_DEFECTO.ramasProtegidas),
    secretos: typeof c.secretos === 'boolean' ? c.secretos : CONFIG_POR_DEFECTO.secretos,
    secretosIgnorar: lista(c.secretosIgnorar, []),
  };
}

/** Escribe la config sólo si no existe (idempotente). Devuelve true si la creó. */
export function crearConfigSiFalta(repo: string, config: Partial<ConfigGitGuard> = {}): boolean {
  const ruta = rutaConfig(repo);
  if (fs.existsSync(ruta)) return false;
  fs.mkdirSync(path.dirname(ruta), { recursive: true, mode: 0o700 });
  const ignorar = path.join(path.dirname(ruta), '.gitignore');
  if (!fs.existsSync(ignorar)) fs.writeFileSync(ignorar, '# Respaldos locales de Remand (deshacer). No se suben.\n*\n');
  fs.writeFileSync(ruta, `${JSON.stringify({ ...CONFIG_POR_DEFECTO, ...config }, null, 2)}\n`, { mode: 0o600 });
  return true;
}

export function globARegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function coincide(nombre: string, globs: string[]): boolean {
  return globs.some((g) => globARegex(g).test(nombre));
}
