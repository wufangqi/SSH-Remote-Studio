'use strict';

const $ = (id) => document.getElementById(id);
const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
const show = (value) => { $('output').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2); };

async function checkContract() {
  const contract = globalThis.SRS_TAURI_CONTRACT;
  if (!contract || contract.schemaVersion !== 1) throw new Error('Contract snapshot is not loaded');
  const [app, info] = await Promise.all([
    invoke('app_info'),
    invoke('contract_info'),
  ]);
  if (info.schemaVersion !== contract.schemaVersion) throw new Error('Backend contract version mismatch');
  $('status').textContent = `${app.productName} ${app.version}`;
  show({ app, contract: info });
}

$('check-contract').onclick = async () => {
  try {
    await checkContract();
  } catch (error) {
    $('status').textContent = 'contract check failed';
    show(error instanceof Error ? error.message : String(error));
  }
};
