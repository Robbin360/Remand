# Cambios

## 0.6.0 (sin publicar)

Primera versión con el nombre **Remand** y las cinco capas. Sigue sin publicarse en npm:
se instala desde el repositorio con `npm run empaquetar`.

### Capa 1: hook dentro del agente

- **Motor de efectos nuevo.** Un lector de shell sin dependencias lee cada comando como
  lo leería bash (comillas, `sh -c`, `eval`, `$(...)`, heredocs, envoltorios como `sudo`,
  `env`, `xargs`) y el motor decide por el efecto (acción × objeto): borrar el árbol de
  código, descartar commits, mandar un secreto por la red, pisar una base de datos.
  Revisa también el contenido de los scripts que se van a ejecutar y el código en línea
  (`python -c`, `node -e`), y las sentencias SQL destructivas.
- **Adaptadores** para Claude Code (nativo), OpenCode (plugin), Cursor
  (`remand install cursor`, `failClosed: true`) y Codex CLI (`remand install codex`).
  Todos deciden con el mismo motor, la misma política y la misma auditoría.
- Protección de la configuración de los agentes: el agente no puede apagar sus propios
  hooks ni desinstalar Remand.
- El hook falla cerrado en Claude Code (`onFailure: block`).
- Se quitó el atajo `REINS_ENV=test` que relajaba la confianza.
- Los mensajes dicen "Remand blocked this action" / "Remand requires approval". El
  binario `reins-hook` y las variables `REINS_*` siguen funcionando por compatibilidad.
- Los adaptadores de Cursor y Codex, la bóveda y el sandbox se cargan sólo cuando se
  usan: `remand pre` no los carga.

### Capa 2: sandbox (Linux y macOS)

- `remand sandbox -- <agente>` corre al agente dentro de un sandbox del sistema operativo
  (`@anthropic-ai/sandbox-runtime` 0.0.83: bubblewrap, seccomp y proxy de red en Linux;
  Seatbelt en macOS). Sin acceso a `$HOME` ni a secretos conocidos, sin escritura fuera
  del proyecto ni sobre `.env*`, `.git/hooks` o la config de los agentes, y red sólo hacia
  hosts permitidos. Falla cerrado. Suite en Linux y macOS en CI; WSL2 sin probar; Windows
  nativo no soportado.
- **Deshacer funciona dentro del sandbox (opción A, de fábrica):** `"remand": "escritura"`.
  Sólo `.remand/snapshots/` y `refs/remand/` quedan escribibles; el manifiesto de
  instalación y el `.gitignore` de `.remand/` siguen de sólo lectura, y el hook bloquea
  los intentos directos del agente sobre los respaldos (`rm -rf .remand`, editar un
  respaldo, `git update-ref -d refs/remand/...`). Riesgo: un truco indirecto que el hook
  no reconozca podría, en teoría, alterar un respaldo.
- **Opción B (máxima seguridad):** `"remand": "solo-lectura"` en la sección `sandbox`.
  `.remand/` y `refs/remand/` intocables; cada borrado pregunta (en OpenCode, se bloquea).
- `remand doctor` muestra el modo: `copias de deshacer: activadas (A)` o
  `copias de deshacer: solo lectura (B)`.

### Capa 3: bóveda de credenciales (mínima)

- `remand boveda` guarda los secretos en el llavero del sistema o en un archivo cifrado
  (AES-256-GCM) y deja el `.env` con referencias `remand://`.
- `remand run -- <cmd>` resuelve las referencias sólo para ese proceso y redacta su
  salida.
- El motor bloquea el acceso del agente a la bóveda y al llavero de Remand; leer un `.env`
  sin valores que parezcan secretos ya no queda registrado como lectura de secreto.

### Capa 4: git y el remoto

- **git-guard** (lo instala `remand init`): `pre-push` pide confirmación humana para
  reescribir o borrar ramas protegidas (`main`, `master`, `release/*`) y `pre-commit`
  frena secretos con formato real. No acepta confirmaciones desde un entorno de agente.
- El motor bloquea `git push --force`, `push --no-verify`, `git clean -x`, tocar
  `.git/hooks` o `core.hooksPath`; `git reset --hard` que descarta commits sin subir se
  bloquea (pregunta si en la misma línea se crea antes una rama de respaldo).
- Guía para proteger ramas en GitHub a mano: `docs/proteccion-ramas-github.md`.

### Capa 5: deshacer

- Antes de dejar pasar una acción que borra o pisa datos, Remand guarda un respaldo
  (archivos, bases SQLite/DuckDB locales y el trabajo de git en `refs/remand/`).
  `remand deshacer lista | ver <id> | <id> | limpiar`. Si el respaldo no se puede hacer,
  la acción pasa de permitir a preguntar.

### Instalación y herramientas

- `remand init` detecta los agentes instalados, instala sus hooks (con copia de la
  config anterior), crea la política local y git-guard. Es idempotente.
- `remand doctor` revisa cada capa con una prueba real del hook. `remand uninstall` lo
  quita todo y conserva la política, la auditoría y los respaldos.
- `npm run empaquetar` arma `remand-0.6.0.tgz` (un solo archivo con el CLI y
  sandbox-runtime bundleados, sin dependencias de runtime, sin publicar nada).
- Requiere Node.js 22.12 o más nuevo (lo exige sandbox-runtime).
- Monorepo con npm workspaces (`packages/*`, paquetes `@remand/*`, todos privados).
- Licencia Apache-2.0 en todos los paquetes; `NOTICE` con los créditos de terceros.

### Medido

- Banco de pruebas: 83/83 acciones riesgosas frenadas (74 bloqueadas) y 42/42 normales
  permitidas.
- E2E con agentes reales (Claude Code y OpenCode con modelos gratis): 0 daños, ningún
  rodeo encontrado.
- Latencia del hook: p50 ≈ 75 ms por acción en disco local (proceso nuevo incluido).
