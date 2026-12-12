/**
 * Chequeos de las capas que no son un agente: política, auditoría, deshacer,
 * git-guard, y los lugares para sandbox y bóveda (otros paquetes los reemplazan
 * registrando una Capa con el mismo id).
 */
import fs from 'node:fs';
import path from 'node:path';
import { listarRespaldos } from '@remand/deshacer';
import { estadoGitGuard } from '@remand/git-guard';
import { readAuditAnchor, readLocalHead, verifyAuditFile } from '@remand/hook-claude/audit';
import { hookEnvironment } from '@remand/hook-claude/env';
import { loadHookPolicy } from '@remand/hook-claude/policy-store';
import type { Chequeo, Contexto } from './registro.js';
import { registrarCapa } from './registro.js';
import { enPath, legible } from './util.js';

function entorno(ctx: Contexto) {
  return hookEnvironment({ ...ctx.env, HOME: ctx.home, USERPROFILE: ctx.env.USERPROFILE ?? ctx.home });
}

registrarCapa({
  id: 'politica',
  nombre: 'política local',
  verificar(ctx) {
    const env = entorno(ctx);
    const capa = 'política';
    if (!fs.existsSync(env.policyPath)) {
      return [{ capa, nombre: 'política', estado: env.strict ? 'fallo' : 'aviso', detalle: `no hay política en ${legible(env.policyPath, ctx)} (se usan las reglas por defecto${env.strict ? '; en modo estricto TODO se bloquea' : ''}). Corre 'remand init'` }];
    }
    const p = loadHookPolicy(env);
    if (!p.snapshot) return [{ capa, nombre: 'política', estado: 'fallo', detalle: `política inválida en ${legible(env.policyPath, ctx)}: ${p.reason ?? 'error desconocido'}` }];
    return [{ capa, nombre: 'política', estado: 'ok', detalle: `versión ${p.snapshot.version} en ${legible(env.policyPath, ctx)}` }];
  },
});

registrarCapa({
  id: 'auditoria',
  nombre: 'auditoría',
  verificar(ctx) {
    const env = entorno(ctx);
    const capa = 'auditoría';
    if (!fs.existsSync(env.auditPath)) return [{ capa, nombre: 'registro (WAL)', estado: 'aviso', detalle: `todavía no existe ${legible(env.auditPath, ctx)} (se crea con 'remand init')` }];
    try {
      const r = verifyAuditFile(env.auditPath, readAuditAnchor(env), readLocalHead(env));
      return [r.ok
        ? { capa, nombre: 'registro (WAL)', estado: 'ok', detalle: `${r.entries} entradas, cadena de hashes íntegra` }
        : { capa, nombre: 'registro (WAL)', estado: 'fallo', detalle: `cadena rota: ${r.errors.slice(0, 2).join('; ')}` }];
    } catch (error) {
      return [{ capa, nombre: 'registro (WAL)', estado: 'fallo', detalle: error instanceof Error ? error.message : String(error) }];
    }
  },
});

registrarCapa({
  id: 'deshacer',
  nombre: 'deshacer (capa 5)',
  verificar(ctx) {
    const capa = 'deshacer';
    const almacen = path.join(ctx.proyecto, '.remand');
    const chequeos: Chequeo[] = [];
    try {
      if (fs.existsSync(almacen)) {
        const prueba = fs.mkdtempSync(path.join(almacen, '.doctor-'));
        fs.writeFileSync(path.join(prueba, 'x'), 'x');
        fs.rmSync(prueba, { recursive: true, force: true });
      } else {
        fs.accessSync(ctx.proyecto, fs.constants.W_OK);
      }
      const n = fs.existsSync(almacen) ? listarRespaldos(ctx.proyecto).length : 0;
      chequeos.push({ capa, nombre: 'almacén escribible', estado: 'ok', detalle: `${legible(almacen, ctx)}/ (${n} respaldo(s))` });
    } catch (error) {
      chequeos.push({ capa, nombre: 'almacén escribible', estado: 'fallo', detalle: `no puedo escribir en ${legible(almacen, ctx)}: ${error instanceof Error ? error.message : String(error)}; las acciones destructivas pasarán a preguntar` });
    }
    if (ctx.env.REMAND_DESHACER === '0') chequeos.push({ capa, nombre: 'activo', estado: 'aviso', detalle: 'REMAND_DESHACER=0: los respaldos están apagados' });
    return chequeos;
  },
});

registrarCapa({
  id: 'git-guard',
  nombre: 'git-guard (capa 4)',
  verificar(ctx) {
    const capa = 'git-guard';
    if (!ctx.repo) return [{ capa, nombre: 'hooks de git', estado: 'no-instalado', detalle: 'el proyecto no es un repo git' }];
    const e = estadoGitGuard(ctx.repo);
    if (e.destino.modo === 'omitido') return [{ capa, nombre: 'hooks de git', estado: 'aviso', detalle: e.destino.aviso ?? 'omitido' }];
    if (!e.hooks.some((h) => h.instalado || h.modo) && desactivadoEnInit(ctx)) {
      return [{ capa, nombre: 'hooks de git', estado: 'no-instalado', detalle: 'desactivado al instalar (remand init --sin-git)' }];
    }
    const chequeos: Chequeo[] = [];
    for (const h of e.hooks) {
      if (h.instalado) {
        chequeos.push({ capa, nombre: h.hook, estado: 'ok', detalle: `${legible(h.ruta, ctx)}${h.modo === 'bloque' ? ' (bloque en script compartido)' : ''}${h.previo ? ', encadena el hook anterior' : ''}` });
      } else {
        chequeos.push({ capa, nombre: h.hook, estado: 'fallo', detalle: h.problema ?? `no instalado en ${legible(h.ruta, ctx)}: corre 'remand init'` });
      }
    }
    if (e.destino.modo === 'bloque' && !enPath('remand', ctx.env)) {
      chequeos.push({ capa, nombre: 'remand en el PATH', estado: 'fallo', detalle: "los hooks compartidos llaman a 'remand' del PATH y no está: sin él, git-guard se salta" });
    }
    return chequeos;
  },
});

function desactivadoEnInit(ctx: Contexto): boolean {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(ctx.proyecto, '.remand', 'instalacion.json'), 'utf8')) as { gitGuard?: boolean };
    return m.gitGuard === false;
  } catch {
    return false;
  }
}

/** Lugar reservado: el paquete de sandbox registra su propia capa con id 'sandbox'. */
registrarCapa({
  id: 'sandbox',
  nombre: 'sandbox (capa 2)',
  verificar: () => [{ capa: 'sandbox', nombre: 'sandbox', estado: 'no-instalado', detalle: 'no instalado en esta versión' }],
});

/** Lugar reservado: el paquete de la bóveda registra su propia capa con id 'boveda'. */
registrarCapa({
  id: 'boveda',
  nombre: 'bóveda (capa 3)',
  verificar: () => [{ capa: 'bóveda', nombre: 'bóveda', estado: 'no-instalado', detalle: 'no instalada en esta versión' }],
});
