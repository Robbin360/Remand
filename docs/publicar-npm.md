# Publicar Remand en npm

Se publican cinco paquetes con la misma versión:

- **`remand`**: el CLI, con `@remand/*`, `@anthropic-ai/sandbox-runtime` 0.0.84 y
  zod 4.6.7 bundleados en `dist/remand.js`;
- **`remand-win32-x64`** y **`remand-win32-arm64`**: el binario `bin/srt-win.exe`
  (backend experimental de Windows nativo);
- **`remand-linux-x64`** y **`remand-linux-arm64`**: el binario
  `bin/apply-seccomp`.

Cada paquete de plataforma declara `os` y `cpu`; `remand` los declara como
`optionalDependencies` con la versión exacta, así que npm instala sólo el que
coincide con la máquina. Los paquetes `@remand/*` del monorepo siguen privados.

El tarball principal:

- no declara `dependencies`: el CLI, los `@remand/*` y sandbox-runtime (con zod)
  van en `dist/remand.js`;
- declara los cuatro paquetes de plataforma como `optionalDependencies`;
- deja en `dist/vendor/java-proxy-agent/srt-proxy-agent.jar` sólo el JAR del
  proxy Java (12 KB): sandbox-runtime lo usa en una única ruta y es el mismo en
  macOS y Linux, así que duplicarlo en cuatro paquetes no aporta nada; los
  binarios que dependen de `os`/`cpu` no viajan en el principal;
- exige `engines.node >= 22.12.0` (lo que pide sandbox-runtime) y licencias de
  terceros en `NOTICE`;
- sale con `private: true` por defecto (`npm run empaquetar`): sólo `--publicar`
  lo quita, agrega `publishConfig.provenance` y lo deja listo para publicar. Un
  tarball público sigue necesitando `bwrap`, `socat` y `rg` en el sistema para el
  sandbox de Linux, `rg` en macOS y, en Windows nativo, `remand sandbox instalar`
  (UAC); no van incluidos.

El workflow `.github/workflows/publish.yml` corre los tests, arma los cinco
tarballs con `--publicar`, verifica su contenido (el principal no puede llevar
binarios de plataforma) y publica **primero los cuatro paquetes de plataforma y
después `remand`**. El orden importa: si `remand` se publica antes que sus
`optionalDependencies`, npm no encuentra los binarios al instalar. Se lanza a
mano desde **Actions → publish → Run workflow**; no se dispara con un push.

## Probar el empaquetado sin publicar

```sh
npm run empaquetar -- --destino dist --publicar
node scripts/verificar-tarballs.mjs dist
cd packages/cli/paquete && npm pack --dry-run
cd ../paquete-plataformas/remand-linux-x64 && npm pack --dry-run   # igual para los otros tres
```

Para instalar en un prefijo temporal sin depender del registro, se instala el
principal junto con el paquete de la plataforma actual y `--omit=optional` (los
opcionales explícitos sí se instalan):

```sh
npm install -g --prefix /tmp/remand-prueba --omit=optional \
  dist/remand-0.6.0.tgz dist/remand-linux-x64-0.6.0.tgz
HOME=/tmp/remand-home /tmp/remand-prueba/bin/remand --version
```

Si se instala sólo `remand` sin el paquete de plataforma (por ejemplo con
`--omit=optional`), el sandbox falla con un error que nombra el paquete faltante
y muestra `npm install -g remand-<os>-<cpu>@<versión>`; no es un `ENOENT`.

## Primera publicación (requiere token)

npm todavía no permite configurar trusted publishing para un paquete que no
existe. El primer publish necesita un token; a partir del segundo se puede usar
OIDC.

1. En npmjs.com: **Access Tokens → Generate New Token → Granular Access Token**.
   - Permisos: lectura y escritura sobre `remand` y los cuatro `remand-*`.
   - Si la cuenta tiene 2FA, marca **Bypass 2FA** (o usa un token de automatización).
   - Copia el token una sola vez.
2. En GitHub: **Settings → Secrets and variables → Actions → New repository secret**.
   - Nombre: `NPM_TOKEN`
   - Valor: el token del paso anterior.
3. En GitHub: **Actions → publish → Run workflow**.
   - `dist-tag`: `latest`
   - `auth`: `token`
4. El job `npm publish` corre en el entorno `npm`. Si le agregas revisores, la
   publicación espera aprobación humana.

Verificación después del publish:

```sh
npm view remand version dist-tags
npm view remand@0.6.0 dist.integrity
npm view remand-linux-x64 version
npx -y remand@0.6.0 --version
npm audit signatures            # en un proyecto que tenga remand instalado
```

## Publicaciones siguientes (sin token, trusted publishing)

1. En npmjs.com, repite **Settings → Trusted publishing** en cada uno de los
   cinco paquetes (`remand`, `remand-win32-x64`, `remand-win32-arm64`,
   `remand-linux-x64`, `remand-linux-arm64`):
   - Provider: GitHub Actions
   - Repository: `Robbin360/remand`
   - Workflow: `publish.yml`
   - Environment: `npm`
2. En GitHub, borra el secret `NPM_TOKEN` cuando ya no lo necesites.
3. **Actions → publish → Run workflow** con `auth: oidc`.

Con OIDC no hay token de larga vida: npm verifica la identidad del workflow y emite la
provenance. Requiere `permissions.id-token: write` (ya está en el workflow) y npm CLI
11.5.1 o superior (el workflow actualiza npm antes de publicar).

## Reglas y problemas frecuentes

- Una versión publicada **no se puede reemplazar**. Si el publish falla después de
  subir la versión, hay que subir la versión (patch) y volver a intentar.
- Los paquetes de plataforma se publican antes que `remand`; el workflow ya lo
  hace en ese orden. Si falta uno, el error de runtime nombra el paquete y cómo
  instalarlo.
- Si un tarball sale con `private: true`, se empaquetó sin `--publicar`.
- Si npm rechaza la provenance, revisa que `repository.url` de los cinco
  paquetes sea `git+https://github.com/Robbin360/remand.git` y que el workflow
  tenga `id-token: write`.
- Para una beta: usa el dist-tag `next` (`npm install -g remand@next`).
- Para retirar una versión: `npm deprecate remand@0.6.0 "mensaje"` (no borra el
  historial).
