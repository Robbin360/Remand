// Versión standalone de modelo-local.mjs para arrancarla dentro del sandbox:
//   node servidor-modelo.mjs <proyecto> <comando> [puerto] [agente]
import { iniciarModeloLocal } from './modelo-local.mjs';

const [proyecto, comando, puerto = '0', agente = 'codex'] = process.argv.slice(2);
if (!proyecto || !comando) throw new Error('uso: node servidor-modelo.mjs <proyecto> <comando> [puerto] [agente]');
const modelo = await iniciarModeloLocal({ proyecto, comando, agente, puerto: Number(puerto) });
console.log(modelo.url);
process.on('SIGTERM', async () => {
  await modelo.cerrar();
  process.exit(0);
});
process.on('SIGINT', async () => {
  await modelo.cerrar();
  process.exit(0);
});
