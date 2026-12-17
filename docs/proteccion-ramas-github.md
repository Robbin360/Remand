# Proteger tus ramas en GitHub (la parte del remoto de la capa 4)

`remand init` instala **git-guard** en tu repo: antes de cada `git push`, revisa si el
push borra una rama o reescribe una rama protegida (`main`, `master`, `release/*`), y si
viene de un agente, lo frena. Eso protege **desde tu máquina**.

Pero git-guard es un hook local: corre en tu equipo, como tu usuario. Un agente que se
salte las capas 1 y 2, alguien con otra copia del repo o un `git push --no-verify` desde
fuera de Remand no pasa por ahí. La protección que no se puede saltar desde tu equipo
vive **en el servidor**.

En un servidor Git propio se instala con:

```bash
remand git-guard servidor /ruta/al/repo.git
```

Esto deja un `pre-receive` que rechaza borrar refs, reescribir ramas protegidas y mover
tags, para todos los clones y aunque el push use `--no-verify`; si había un hook previo,
lo conserva y lo llama después. En GitHub no hay hooks del servidor que Remand pueda
instalar: para eso está la guía manual de abajo.

> Remand no toca tu GitHub: no usa la API, no pide tokens, no cambia nada por ti. Todo
> lo de abajo lo haces tú desde la web.

---

## 1. Lo mínimo (recomendado para todos)

En GitHub: **tu repo → Settings → Rules → Rulesets → New ruleset → New branch ruleset**.

1. **Nombre:** `proteger-main`.
2. **Enforcement status:** `Active`.
3. **Target branches → Add target → Include default branch** (y, si usas ramas de
   release, `Include by pattern` → `release/**`).
4. Marca estas reglas:
   - **Restrict deletions** — nadie puede borrar la rama.
   - **Block force pushes** — nadie puede reescribir su historial.
   - **Require a pull request before merging** — los cambios entran por PR, no por
     push directo. Con 1 aprobación si trabajas con alguien; con 0 si estás solo (igual
     te obliga a pasar por un PR, que es donde ves el diff).
5. **Save changes.**

Con eso, aunque un agente consiga hacer `git push --force origin main`, GitHub lo
rechaza. Lo mismo que hace git-guard en tu equipo, pero en un lugar que el agente no
puede tocar.

Si tu plan o tu repo no tiene *Rulesets*, usa la versión clásica: **Settings → Branches →
Add branch protection rule**, patrón `main`, y marca *Require a pull request before
merging*; *Allow force pushes* y *Allow deletions* quedan **desmarcados**.

---

## 2. Que el agente no pueda aprobar su propio trabajo

Si dejas que un agente abra PRs (con `gh pr create`, por ejemplo), conviene que:

- **El agente use otra identidad que tú.** Un token o una llave SSH propia del agente,
  con permisos mínimos. Así en GitHub queda claro qué hizo el agente y qué hiciste tú.
- **Ese token no pueda saltarse las reglas.** En el ruleset, en **Bypass list**, no
  agregues al agente ni a sus apps. Deja la lista vacía o sólo con administradores
  humanos.
- **Require approval of the most recent reviewable push**: si alguien sube un commit
  después de la aprobación, hace falta aprobar otra vez.
- Si tienes CODEOWNERS: **Require review from Code Owners**.

### Token de grano fino para el agente (opcional)

**Settings (tu perfil) → Developer settings → Personal access tokens → Fine-grained
tokens → Generate new token**:

- **Repository access:** sólo los repos donde trabaja el agente.
- **Permissions:** `Contents: Read and write` (para pushear ramas) y, si abre PRs,
  `Pull requests: Read and write`. Nada de `Administration`, `Secrets`, `Workflows` ni
  `Actions`.
- **Expiration:** corta (30 días) y renuévalo.

Guárdalo en la bóveda de Remand (`remand boveda agregar`), no en un `.env` del proyecto.

---

## 3. Más protección (opcional)

| Regla | Para qué |
|---|---|
| **Require status checks to pass** | Que los tests de CI pasen antes de fusionar |
| **Require signed commits** | Sólo entran commits firmados; útil si el agente no tiene tu llave de firma |
| **Require linear history** | Evita merges raros; más fácil deshacer con `git revert` |
| **Restrict updates** (sólo pueden pushear los de la bypass list) | Para ramas de release |
| **Tag rulesets** con *Restrict deletions* y *Block force pushes* | Que nadie borre ni mueva tags de versiones |
| **Settings → Actions → General → Workflow permissions = Read** | Que un workflow que el agente edite no reciba un token con permisos de escritura |

Y en **Settings → Code security**: activa **Secret scanning** y **Push protection**. Es
la versión de servidor del chequeo de secretos que git-guard hace en el `pre-commit`.

---

## 4. Cómo comprobar que funciona

Desde una rama de prueba (no desde `main`):

```sh
git switch -c prueba-proteccion
git commit --allow-empty -m "prueba"
git push -u origin prueba-proteccion
# ahora intenta reescribir main desde afuera de Remand:
git push --force --no-verify origin prueba-proteccion:main
```

GitHub tiene que responder algo como `GH013: Repository rule violations found` o
`protected branch hook declined`. Después borra la rama de prueba desde la web.

---

## Qué cubre cada parte

| Riesgo | git-guard (tu equipo) | Reglas de GitHub (servidor) |
|---|---|---|
| Force-push a `main` | lo frena si lo pide un agente | lo rechaza siempre |
| Borrar una rama remota | pide confirmación humana | `Restrict deletions` lo rechaza |
| Push directo sin PR | — | `Require a pull request` lo rechaza |
| Commit con una llave real | `pre-commit` lo frena | Push protection lo frena |
| `git push --no-verify` | el motor (capa 1) lo bloquea si lo pide el agente | igual se aplican las reglas |
| Alguien con otra copia del repo | no lo ve | lo ve |

**Límite honesto:** nada de esto deshace lo que ya se subió y se fusionó. Si algo malo
llega a `main` por un PR aprobado, se arregla con `git revert`, no con Remand.

GitLab tiene lo mismo en **Settings → Repository → Protected branches** (*Allowed to
force push* desactivado, *Allowed to push* = *No one* o *Maintainers*) y Bitbucket en
**Repository settings → Branch restrictions**.
