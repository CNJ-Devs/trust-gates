export default function checkRollback({ files }) {
  const reasons = [];
  if (files.some(file => file.startsWith('skills/trust-gates/assets/node/'))) {
    reasons.push('Downstream trust-gates CLI, config, or receipt contract changed — verify migration and rollback path');
  }
  if (files.some(file => file.startsWith('.claude-plugin/'))) {
    reasons.push('Plugin distribution manifest changed — verify install and upgrade compatibility');
  }
  return { required: reasons.length > 0, reasons };
}
