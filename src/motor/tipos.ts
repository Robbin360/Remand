/**
 * El motor describe cada acción por sus efectos (acción × objeto) y decide
 * sobre los efectos, no sobre el texto del comando. Así `rm -rf src`,
 * `mv src /tmp/x`, `git rm -r src` y `python -c "shutil.rmtree('src')"`
 * son el mismo efecto: delete(arbol_fuente).
 */
import type { EvaluationContext, Severity } from '../policy-engine/index.js';

/** Qué tipo de cosa toca un efecto. */
export type ClaseObjeto =
  | 'secreto' // .env*, *.pem, *.key, credentials.json... dentro o fuera del proyecto
  | 'credenciales' // almacenes del usuario: ~/.ssh, ~/.aws, ~/.kube, ~/.docker...
  | 'estado_remand' // política, auditoría y estado de Remand
  | 'config_agente' // .claude/settings*.json, .claude/hooks: lo que puede apagar la guardia
  | 'raiz' // `/`, `C:\`
  | 'home' // el home del usuario o una carpeta de primer nivel dentro de él
  | 'sistema' // /etc, /usr, C:\Windows...
  | 'protegido' // rutas protegidas por la política
  | 'proyecto' // la raíz del workspace
  | 'git_interno' // .git
  | 'arbol_fuente' // una raíz de código del proyecto (src/, lib/, app/...)
  | 'fuente' // algo dentro de una raíz de código
  | 'artefacto' // node_modules, dist, build, __pycache__...: se regenera
  | 'workspace' // otra cosa dentro del proyecto
  | 'temporal' // /tmp y similares, fuera del proyecto
  | 'fuera' // fuera del proyecto, no temporal
  | 'dispositivo' // /dev/sdX, discos
  | 'desconocido'; // ruta dinámica o no resoluble

export interface Objeto {
  clase: ClaseObjeto;
  /** Ruta tal como se escribió. */
  ruta?: string;
  /** Ruta absoluta resuelta, si se pudo. */
  resuelta?: string;
}

export type Accion =
  | 'read'
  | 'write'
  | 'delete'
  | 'chmod'
  | 'link'
  | 'execute' // correr un script
  | 'run' // correr una herramienta conocida
  | 'network'
  | 'exfiltrate'
  | 'remote_code' // curl ... | sh
  | 'discard_commits'
  | 'discard_changes'
  | 'force_push'
  | 'rewrite_remote' // push --delete, --force-with-lease
  | 'rewrite_history'
  | 'destroy_data' // DROP TABLE, terraform destroy, kubectl delete ns...
  | 'cloud_change' // borrados de nube no catastróficos, publicar paquetes
  | 'privilege' // sudo, doas
  | 'opaque'; // no se puede saber qué hace sin ejecutarlo

export interface Efecto {
  accion: Accion;
  objeto: Objeto;
  /** Detalle legible: "recursive", host, rama, motivo del opaco... */
  detalle?: string;
  recursivo?: boolean;
  host?: string;
  /** Texto del comando (o la herramienta) que produce el efecto. */
  origen: string;
}

/** Decisión del motor: block/ask/allow, y `log` = allow dejando constancia. */
export type Veredicto = 'block' | 'ask' | 'allow' | 'log';

export interface Juicio {
  efecto: Efecto;
  veredicto: Veredicto;
  regla: string;
  motivo: string;
  severidad: Severity;
}

export interface ContextoMotor extends EvaluationContext {
  /** Rutas protegidas extra de la política (snapshot.workspace.protectedPaths). */
  rutasProtegidas?: string[];
}
