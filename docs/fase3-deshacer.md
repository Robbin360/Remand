# Fase 3: deshacer

Objetivo: que una acción destructiva que Remand deja pasar (allow/log) o que un
humano aprueba (ask) se pueda revertir con un comando, sin depender de que el
agente se porte bien.

## Flujo en `remand-hook pre`

```
payload -> motor (efectos -> juicios) -> decisión del engine
        -> si la decisión emitida no es deny:
             plan de respaldo (packages/deshacer/src/plan.ts)
             -> vacío: nada (latencia ~+1 ms)
             -> respaldo (packages/deshacer/src/almacen.ts, git.ts)
                  ok      -> id en el motivo y en la auditoría (snapshotId)
                  límite  -> allow pasa a ask (regla deshacer.limite)
                  fallo   -> allow pasa a ask (regla deshacer.fallo)
                  (REMAND_DESHACER_AL_FALLAR=deny: deny en vez de ask)
        -> auditoría -> entrega
```

Lo bloqueado no se respalda (no va a correr). En clientes sin ASK (OpenCode) un ask
se entrega como deny, así que tampoco se respalda.

El tiempo del respaldo no cuenta para `REMAND_HOOK_DEADLINE_MS` (que mide la
evaluación), pero sí aparece en `latencyMs` de la auditoría.

## Qué se respalda

| Efecto del motor | Respaldo |
|---|---|
| `delete` de archivo/carpeta que existe (no artefacto ni temporal) | copia |
| `delete` con comodín simple (`rm *.tmp`) | copia de lo que coincide hoy |
| `write` sobre un archivo que existe (Write, Edit, `>`, `tee`, `cp`, `sed -i`, `dd of=`) | copia |
| `write` con `>>` | nada (sólo agrega) |
| `mv a b` con `b` existente | copia de `a` y `b` |
| `sqlite3`/`duckdb` que escribe un `.db` local | copia del `.db` y `-wal`/`-shm`/`-journal` |
| `discard_changes`/`discard_commits` de git | HEAD, `git stash create`, ramas, stashes |
| `git clean -fd` | lo anterior + copia de los archivos sin seguimiento |
| `rewrite_history` (`branch -D`, `branch -f`, `filter-branch`...) | ramas y stashes |
| acción opaca que pide permiso, dentro de un repo con cambios sin commitear | `git stash create` (sin repo o sin cambios no crea nada ni falla) |

Las carpetas regenerables (`node_modules`, `.venv`, `dist`, `build`...) dentro de
una carpeta respaldada no se copian; `ver` y la restauración lo dicen.

## Almacén

```
<raíz del repo o cwd>/.remand/
  .gitignore            "*": git status no lo muestra y git clean -fd no lo borra
  snapshots/<id>/
    manifest.json       comando (redactado), herramienta, agente, cliente, cwd,
                        regla/veredicto, rutas, tipo, bytes, modo, sha256, git
    datos/<n>           copias
refs/remand/snapshots/<id>/{head,wip,ramas/*,stash/*}
```

`id` = `AAAAMMDD-HHMMSS-xxxxxx`. Se escribe en `.<id>.tmp` y se renombra al final:
un hook que muere a la mitad no deja un respaldo a medias (la retención limpia los
`.tmp` de más de una hora). Las copias usan `COPYFILE_FICLONE` (reflink en btrfs,
XFS, APFS; copia normal si no), nunca hardlinks.

## Restaurar

`remand-hook deshacer <id>`:

1. verifica los hashes de las copias (si alguien las tocó, no restaura);
2. respalda el estado actual de lo mismo (la restauración también se deshace);
3. git: recrea ramas y stashes que falten; si el respaldo es de trabajo,
   `git reset --hard <head>` y `git stash apply --index <wip>`; exige estar en la
   misma rama;
4. vuelve a poner cada archivo o carpeta (con permisos y enlaces simbólicos).

## Protección

El motor clasifica cualquier ruta con un tramo `.remand` y cualquier
`refs/remand/...` como `estado_remand`: borrar, escribir, mover o leer desde la
shell se bloquea. También se bloquean `git update-ref`/`filter-branch` cuando la
línea nombra `refs/remand` (aunque los refs lleguen por tubería) y
`remand-hook deshacer limpiar`. `remand-hook deshacer <id>` pide permiso.

## Límites conocidos

- Destinos que sólo se conocen al ejecutar: `rm "$X"`, `xargs rm`, `find -exec`,
  scripts o código opaco. El plan los anota como "sin cobertura" en el manifiesto.
- Lo que no es un archivo local: red, nube, `git push`, bases en servidores
  (Postgres, MySQL, Redis...).
- `git -C otro/repo`, `--git-dir`, otros worktrees: el respaldo git usa el repo del
  cwd. `git worktree remove --force` no respalda el worktree borrado.
- Archivos o carpetas más grandes que el límite: pasan a pedir permiso, no se
  respaldan.
- `cp a carpeta/` que pisa `carpeta/a`: no se detecta.
- Escrituras a SQLite desde código (`python -c "sqlite3.connect(...)"`) no se ven
  como escritura del `.db`.
- Copiar un `.db` mientras otro proceso lo escribe puede dar una copia inconsistente.
- Un `.env` que se pisa se copia dentro de `.remand/` (ignorado por git, protegido
  del agente, pero es otra copia del secreto en disco).
- La restauración de git usa `reset --hard`: lo que había después queda en el
  respaldo previo que crea la propia restauración.
