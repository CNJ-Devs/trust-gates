export default function checkRollback({ files }) {
  const reasons = [];
  if (files.some(file => file.startsWith('skills/trust-gates/scripts/'))) {
    reasons.push('Trust Gates CLI, config, setup-inspection, or receipt contract changed — verify migration and rollback path');
  }
  if (files.some(file => file.startsWith('skills/trust-gates/assets/templates/'))) {
    reasons.push('Trust Gates JSON schemas or .trust-gates/.gitignore template changed — verify schema backward compatibility and rollback safety');
  }
  if (files.some(file => file === 'package.json' || file.startsWith('.claude-plugin/'))) {
    reasons.push('Package bin or plugin distribution manifest changed — verify install and upgrade compatibility');
  }
  return { required: reasons.length > 0, reasons };
}
