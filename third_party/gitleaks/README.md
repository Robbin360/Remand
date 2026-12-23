# gitleaks: reglas de secretos (copia textual)

`gitleaks.toml` es una copia **textual, sin editar** del archivo de reglas por defecto de
[gitleaks](https://github.com/gitleaks/gitleaks), tomado de:

- tag `v8.30.1`, commit `83d9cd684c87d95d656c1458ef04895a7f1cbd8e`
- https://raw.githubusercontent.com/gitleaks/gitleaks/83d9cd684c87d95d656c1458ef04895a7f1cbd8e/config/gitleaks.toml
- sha256 `e163e53b9e7e8a8511e77271e2b323ed057759542a6d988258afe3a1fa329caf` (también en `SOURCE.json`)

Licencia: MIT, `Copyright (c) 2019 Zachary Rice`. El texto completo está en `LICENSE` (copiado
del mismo commit) y en el `NOTICE` de la raíz del repo.

Remand no usa el binario de gitleaks: lee este archivo y ejecuta sus expresiones regulares
con el motor de JavaScript (`packages/motor/src/motor/secretos/`). Las expresiones están
escritas para RE2 (Go); el cargador las traduce al vuelo (modificadores `(?i)`, `(?-i:...)`,
`(?s:...)`, clases POSIX `[[:alnum:]]`, `\z`) y descarta con motivo las que no puede traducir.
Nunca se edita este archivo a mano.

## Actualizar

1. Bajar `config/gitleaks.toml` y `LICENSE` de un commit fijo de gitleaks y reemplazar los
   de esta carpeta.
2. Actualizar `commit`, `tag`, `url` y `sha256` en `SOURCE.json`.
3. Regenerar el módulo embebido: `node scripts/vendorizar-gitleaks.mjs`.
4. `npm test` (un test compara byte a byte el módulo embebido con este archivo y su sha256).
