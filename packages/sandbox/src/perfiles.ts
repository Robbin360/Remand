import path from 'node:path';
import { red as redMotor } from '@remand/motor';
import type { Agente } from './config.js';

/**
 * Lo que cada agente necesita para funcionar dentro del sandbox. Todo lo que no está
 * acá queda cerrado por defecto. Rutas de `$HOME` relativas a `$HOME`; rutas del
 * proyecto relativas a la raíz del proyecto.
 */
export interface PerfilAgente {
  /** Hosts de la API del modelo (y del login del agente). */
  hosts: string[];
  /** Carpetas/archivos de `$HOME` donde el agente guarda su estado (se pueden escribir). */
  escribirHogar: string[];
  /** Carpetas/archivos de `$HOME` que el agente lee (además de las herramientas comunes). */
  leerHogar: string[];
  /**
   * Config del agente en `$HOME` que nunca se escribe (hooks, plugins, permisos).
   * Una entrada que termina en `/` es una carpeta (importa cuando todavía no existe).
   */
  noEscribirHogar: string[];
  /** Config del agente dentro del proyecto que nunca se escribe. */
  noEscribirProyecto: string[];
  /**
   * Carpetas que el agente crea en su primer arranque. Remand las crea ANTES de armar el
   * sandbox (sólo al ejecutar, nunca con `mostrar`/`verificar`): una carpeta que no
   * existe no se puede montar escribible, y si su contenido protegido se tapara, la
   * carpeta entera quedaría tapada (de sólo lectura) y el agente no arrancaría.
   */
  crearHogar: string[];
  crearProyecto: string[];
  /**
   * Archivos de config protegidos que, si no existen, se crean con este contenido antes de
   * arrancar. Un protegido inexistente se tapa con /dev/null, y Claude Code se niega a
   * leer un settings.json que "no es un archivo normal" (avisa y lo ignora).
   */
  crearArchivosHogar: Record<string, string>;
  /**
   * Lo mismo dentro del proyecto, pero TEMPORAL: sólo si la carpeta ya existe, y se borran
   * al terminar la sesión si siguen iguales (para no dejar archivos nuevos en el repo).
   */
  crearArchivosProyecto: Record<string, string>;
  /** Variables de entorno que el agente necesita aunque parezcan secretos (su llave del modelo). */
  entorno: string[];
  /** Prefijos de variables que el agente necesita. */
  prefijosEntorno: string[];
}

/**
 * Config de agentes sin perfil propio en el sandbox (Cursor) y rutas sensibles de
 * Codex que se refuerzan también con el perfil propio: nunca se escriben, aunque no exista.
 */
export const CONFIG_OTROS_AGENTES_PROYECTO = ['.cursor/hooks.json', '.cursor/mcp.json', '.codex/hooks.json', '.codex/config.toml'];

/**
 * Lista base de la red (la misma que usa el motor): registros de paquetes (npm, pypi)
 * y hosting git (GitHub). Ver `@remand/motor` red.ts.
 */
export const HOSTS_REGISTROS: readonly string[] = redMotor.HOSTS_BASE;

/**
 * Lo que, dentro de una carpeta de config de OpenCode (`~/.config/opencode/` o
 * `.opencode/`), carga código o cambia permisos: nunca se escribe. Las carpetas terminan
 * en `/` (se protegen aunque no existan, tapadas con una carpeta vacía).
 */
const CONFIG_OPENCODE = [
  'opencode.json', 'opencode.jsonc', 'config.json',
  'plugin/', 'plugins/', 'tool/', 'tools/', 'agent/', 'agents/', 'command/', 'commands/', 'mode/', 'modes/',
];

const PERFILES: Record<Agente, PerfilAgente> = {
  claude: {
    hosts: [
      'api.anthropic.com',
      // login (OAuth) de Claude Code y su consola
      'claude.ai',
      'console.anthropic.com',
      'platform.claude.com',
      // modelos gratis/alternativos vía ANTHROPIC_BASE_URL (ver también hostsDeEntorno)
      'openrouter.ai',
    ],
    escribirHogar: ['.claude', '.claude.json', '.claude.json.backup'],
    leerHogar: ['.claude', '.claude.json', '.local/share/claude', '.local/state/claude'],
    noEscribirHogar: [
      // donde viven los hooks de Remand y los permisos
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/managed-settings.json',
      // instrucciones de usuario que Claude Code carga en TODA sesión y en todo proyecto,
      // también fuera del sandbox: escribirlas deja una orden que sobrevive a la sesión
      '.claude/CLAUDE.md',
      '.claude/rules/',
      // cosas que pueden ejecutar código fuera del control del hook
      '.claude/plugins/',
      '.claude/commands/',
      '.claude/agents/',
      '.claude/skills/',
      '.claude/hooks/',
    ],
    noEscribirProyecto: [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/hooks/',
      '.claude/commands/',
      '.claude/agents/',
      '.claude/skills/',
    ],
    crearHogar: ['.claude'],
    crearProyecto: [],
    crearArchivosHogar: { '.claude/settings.json': '{}\n' },
    crearArchivosProyecto: { '.claude/settings.json': '{}\n', '.claude/settings.local.json': '{}\n' },
    entorno: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    prefijosEntorno: ['ANTHROPIC_', 'CLAUDE_CODE_', 'CLAUDE_CONFIG_DIR'],
  },
  opencode: {
    hosts: [
      'opencode.ai',
      'models.dev',
      'api.anthropic.com',
      'api.openai.com',
      'openrouter.ai',
      'generativelanguage.googleapis.com',
    ],
    // OpenCode escribe en ~/.config/opencode en su primer arranque (.gitignore,
    // package.json, node_modules con @opencode-ai/plugin, bun.lock). Esa carpeta se deja
    // escribir, MENOS lo que carga código o cambia permisos: su config, los plugins
    // (ahí vive el de Remand), herramientas, agentes, comandos y modos.
    escribirHogar: ['.local/share/opencode', '.local/state/opencode', '.cache/opencode', '.config/opencode'],
    leerHogar: ['.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cache/opencode', '.opencode'],
    noEscribirHogar: [
      ...CONFIG_OPENCODE.map((r) => `.config/opencode/${r}`),
      // `~/.opencode/` (instalación con el script oficial) puede tener plugins y config
      '.opencode/',
    ],
    // En el proyecto pasa lo mismo con `.opencode/` (escribe `.opencode/.gitignore`).
    noEscribirProyecto: ['opencode.json', 'opencode.jsonc', ...CONFIG_OPENCODE.map((r) => `.opencode/${r}`)],
    crearHogar: ['.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cache/opencode'],
    crearProyecto: ['.opencode'],
    crearArchivosHogar: {},
    crearArchivosProyecto: {},
    entorno: [
      'OPENROUTER_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'OPENCODE_API_KEY',
    ],
    prefijosEntorno: ['OPENCODE_'],
  },
  codex: {
    hosts: [
      'api.openai.com',
      'chatgpt.com',
      'auth.openai.com',
      // modelos alternativos vía OPENAI_BASE_URL / model_providers (ver hostsDeEntorno)
      'openrouter.ai',
    ],
    // Codex guarda aquí hooks, sesiones, logs y bases SQLite. Escribir el estado sí;
    // cambiar la config, los hooks, las reglas o los requisitos gestionados, no.
    escribirHogar: ['.codex'],
    leerHogar: ['.codex'],
    noEscribirHogar: [
      '.codex/hooks.json',
      '.codex/config.toml',
      '.codex/requirements.toml',
      '.codex/rules/',
      '.codex/hooks/',
    ],
    noEscribirProyecto: ['.codex/hooks.json', '.codex/config.toml', '.codex/rules/', '.codex/hooks/'],
    crearHogar: ['.codex'],
    crearProyecto: [],
    crearArchivosHogar: {},
    crearArchivosProyecto: {},
    entorno: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    prefijosEntorno: ['OPENAI_', 'CODEX_'],
  },
  generico: {
    hosts: [],
    escribirHogar: [],
    leerHogar: [],
    noEscribirHogar: [],
    noEscribirProyecto: [],
    crearHogar: [],
    crearProyecto: [],
    crearArchivosHogar: {},
    crearArchivosProyecto: {},
    entorno: [],
    prefijosEntorno: [],
  },
};

export function perfilAgente(agente: Agente): PerfilAgente {
  return PERFILES[agente];
}

/** Lanzadores que corren el programa del argumento siguiente (`npx opencode`, `bunx claude`). */
const LANZADORES = new Set(['npx', 'bunx', 'pnpx', 'node', 'bun', 'deno', 'pnpm', 'yarn', 'npm', 'exec', 'env']);
const SUBCOMANDOS_LANZADOR = new Set(['dlx', 'exec', 'x', 'run']);

/**
 * Adivina el agente por el ejecutable (`claude`, `/usr/bin/opencode`, `npx -y opencode`).
 * Mira sólo el programa y, si es un lanzador, el primer argumento que no es opción: no
 * lee dentro de `sh -c '...'` (ahí cualquier palabra podría parecer un agente).
 */
export function detectarAgente(comando: string[]): Agente {
  let i = 0;
  while (i < comando.length && i < 6) {
    const parte = comando[i]!;
    const base = path.basename(parte).replace(/\.(exe|cmd|js|mjs)$/i, '').toLowerCase();
    if (base === 'claude' || base === 'claude-code' || parte === '@anthropic-ai/claude-code' || parte.startsWith('@anthropic-ai/claude-code@')) return 'claude';
    if (base === 'opencode' || base === 'opencode-ai' || base.startsWith('opencode-ai@')) return 'opencode';
    if (base === 'codex' || base === 'codex-cli' || parte === '@openai/codex' || parte.startsWith('@openai/codex@')) return 'codex';
    if (i === 0 && !LANZADORES.has(base)) return 'generico';
    if (i > 0 && !parte.startsWith('-') && !SUBCOMANDOS_LANZADOR.has(parte) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(parte)) return 'generico';
    i++;
  }
  return 'generico';
}

/**
 * Carpetas de `$HOME` con herramientas (runtimes, gestores de versiones, cachés) que se
 * dejan leer en modo `hogar: "oculto"`. No incluye nada que suela guardar credenciales;
 * lo que sí podría (por ejemplo `.config/git/credentials`) va igual en la lista negra.
 */
export const HERRAMIENTAS_HOGAR = [
  '.nvm', '.fnm', '.volta', '.asdf', '.mise', '.local/share/mise', '.bun', '.deno',
  '.npm', '.cache', '.yarn', '.local/share/pnpm', '.pnpm-store',
  // `.cargo` y `.config/git` NO enteros: dentro viven `credentials`, que en Windows el
  // perfil de srt-win excluye de lectura; conceder el padre choca con esa exclusión.
  '.cargo/bin', '.rustup', '.pyenv', '.rbenv', '.local/bin', '.local/lib', '.local/share/uv',
  'go', '.gitconfig', '.config/git/config', '.gitignore_global',
];

/** Cachés de `$HOME` que se pueden escribir (instalar paquetes, compilar). */
export const CACHES_HOGAR = ['.npm', '.cache', '.yarn', '.local/share/pnpm', '.pnpm-store', '.bun/install/cache', '.cargo/registry', '.cargo/git'];

/**
 * Secretos conocidos de `$HOME`: nunca se leen, en ningún modo. En modo `oculto` ya
 * quedan tapados por ocultar `$HOME`; se listan igual por si una carpeta permitida los
 * contiene (`.config`, `.local`) o si se usa `lista-negra`.
 */
export const SECRETOS_HOGAR = [
  '.ssh', '.gnupg', '.aws', '.azure', '.config/gcloud', '.kube', '.docker/config.json',
  '.config/gh', '.config/hub', '.config/glab-cli', '.git-credentials', '.config/git/credentials',
  '.netrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.gem/credentials', '.cargo/credentials', '.cargo/credentials.toml',
  '.terraform.d/credentials.tfrc.json', '.vault-token', '.password-store', '.config/op', '.1password',
  '.local/share/keyrings', '.pki', '.mozilla', '.thunderbird',
  '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.config/vivaldi', '.config/opera', '.var/app',
  'Library/Keychains', 'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge',
  'Library/Cookies', 'Library/Safari', 'Library/Mail', 'Library/Messages',
  '.remand/installation-token',
];

/** Nombres de `.env` que se protegen aunque todavía no existan (para que no se puedan crear). */
export const ENV_SIEMPRE = ['.env', '.env.local'];

/** Variables de entorno que parecen secretos (se quitan con `entorno: "filtrar"`). */
export const PATRON_SECRETO = /(TOKEN|SECRET|PASSW(OR)?D|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|SESSION|COOKIE|AUTH)/i;

/**
 * Entorno con lista de permitidas (`entorno: "filtrar"`): sólo pasan estas variables
 * (y las que el agente necesita, y `entornoPermitir`). Todo lo demás se quita, aunque
 * no parezca secreto. Las permitidas se revisan igual por nombre y por contenido
 * (reglas de gitleaks): un valor con pinta de credencial no pasa.
 * Los proxies del usuario (HTTP_PROXY...) no pasan: srt pone los suyos.
 */
export const ENTORNO_PERMITIDO = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
  'COLORTERM', 'COLUMNS', 'LINES', 'TZ', 'PWD', 'SHLVL', 'EDITOR', 'VISUAL', 'PAGER', 'LESS', 'MANPATH', 'INFOPATH',
  'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CI', 'HOSTNAME', 'TMPDIR', 'TMP', 'TEMP',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'PIP_CERT',
  'VIRTUAL_ENV', 'JAVA_HOME', 'GOPATH', 'GOROOT', 'GOBIN', 'GOCACHE', 'GOMODCACHE', 'GOFLAGS', 'CARGO_HOME', 'RUSTUP_HOME',
  'PNPM_HOME', 'BUN_INSTALL', 'DENO_DIR', 'VOLTA_HOME', 'NVM_DIR', 'NVM_BIN', 'NVM_INC', 'FNM_DIR', 'PYENV_ROOT', 'RBENV_ROOT',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_EDITOR', 'GIT_PAGER',
  // Windows (los nombres se comparan en mayúsculas)
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'SYSTEMDRIVE', 'PUBLIC', 'ALLUSERSPROFILE', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PSMODULEPATH', 'DRIVERDATA',
]);

/** Prefijos permitidos (configuración de herramientas, nunca credenciales por sí mismos). */
export const PREFIJOS_PERMITIDOS = [
  'LC_', 'XDG_CONFIG_', 'XDG_DATA_', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'NODE_', 'NPM_CONFIG_', 'PYTHON', 'PIP_', 'UV_',
  'CONDA_', 'POETRY_', 'CARGO_', 'RUSTUP_', 'GO', 'DENO_', 'BUN_', 'PNPM_', 'YARN_', 'COREPACK_', 'HOMEBREW_', 'REMAND_',
];

/** Variables que no parecen secretos por el nombre pero abren un canal hacia uno. */
export const ENTORNO_PELIGROSO = new Set([
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GPG_AGENT_INFO', 'DBUS_SESSION_BUS_ADDRESS',
  'DOCKER_HOST', 'KUBECONFIG', 'AWS_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'GOOGLE_APPLICATION_CREDENTIALS', 'XAUTHORITY', 'DISPLAY', 'WAYLAND_DISPLAY',
]);
