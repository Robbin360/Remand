# Publicar Remand en npm

El paquete que se publica es **`remand`**, un solo archivo (`dist/remand.js`) con el CLI
bundleado. Los paquetes `@remand/*` del monorepo siguen privados.

El workflow `.github/workflows/publish.yml` corre los tests, arma el tarball con
`--publicar` (sin `private: true` y con `publishConfig.provenance`) y lo publica con
provenance. Se lanza a mano desde **Actions → publish → Run workflow**.

## Primera publicación (requiere token)

npm todavía no permite configurar trusted publishing para un paquete que no existe. El
primer publish necesita un token; a partir del segundo se puede usar OIDC.

1. En npmjs.com: **Access Tokens → Generate New Token → Granular Access Token**.
   - Permisos: lectura y escritura sobre el paquete `remand`.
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
npx -y remand@0.6.0 --version
npm audit signatures            # en un proyecto que tenga remand instalado
```

## Publicaciones siguientes (sin token, trusted publishing)

1. En npmjs.com, dentro del paquete `remand`: **Settings → Trusted publishing**.
   - Provider: GitHub Actions
   - Repository: `Robbin360/Remand-mcp`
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
- Si el tarball sale con `private: true`, se empaquetó sin `--publicar`.
- Si npm rechaza la provenance, revisa que `repository.url` del paquete sea
  `git+https://github.com/Robbin360/Remand-mcp.git` y que el workflow tenga
  `id-token: write`.
- Para una beta: usa el dist-tag `next` (`npm install -g remand@next`).
- Para retirar una versión: `npm deprecate remand@0.6.0 "mensaje"` (no borra el
  historial).
