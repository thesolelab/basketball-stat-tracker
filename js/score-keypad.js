// A device-independent score keypad. Read-only fields suppress native keyboards.
const scoreKeypadControllers = new WeakMap();

function resetScoreKeypad(modal) {
  scoreKeypadControllers.get(modal)?.reset();
}

for (const ids of [['teamScoreInput', 'opponentScoreInput'], ['editTeamScore', 'editOpponentScore']]) {
  const fields = ids.map(id => document.getElementById(id));
  const modal = fields[0].closest('.modal-backdrop');
  let active = fields[0];
  const panel = document.createElement('section');
  panel.className = 'score-keypad';
  panel.setAttribute('aria-label', 'Final score number pad');
  const help = document.createElement('p');
  help.id = `${ids[0]}-keypad-help`;
  help.className = 'score-keypad-help';
  help.textContent = 'Select a team score, then tap the numbers below.';
  const status = document.createElement('p');
  status.className = 'score-keypad-status';
  status.setAttribute('role', 'status');
  const grid = document.createElement('div');
  grid.className = 'score-keypad-grid';
  const teamName = field => field.closest('label').querySelector('span').textContent.trim();
  function select(field) {
    active = field;
    fields.forEach(item => item.classList.toggle('score-keypad-selected', item === field));
    status.textContent = `${teamName(active)} score: ${active.value || 'blank'}`;
  }
  function enter(key) {
    let start = active.selectionStart ?? active.value.length;
    let end = active.selectionEnd ?? start;
    let replacement = key;
    if (key === 'clear') { start = 0; end = active.value.length; replacement = ''; }
    if (key === 'backspace') { if (start === end) start = Math.max(0, start - 1); replacement = ''; }
    if (key === 'delete') { if (start === end) end = Math.min(active.value.length, end + 1); replacement = ''; }
    active.setRangeText(replacement, start, end, 'end');
    active.dispatchEvent(new Event('input', { bubbles: true }));
    active.dispatchEvent(new Event('change', { bubbles: true }));
    status.textContent = `${teamName(active)} score: ${active.value || 'blank'}`;
  }
  for (const key of ['1','2','3','4','5','6','7','8','9','clear','0','backspace']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.scoreKey = key;
    button.textContent = key === 'clear' ? 'Clear' : key === 'backspace' ? '⌫' : key;
    button.setAttribute('aria-label', key === 'backspace' ? 'Delete last digit' : key === 'clear' ? 'Clear score' : key);
    button.addEventListener('click', () => enter(key));
    grid.append(button);
  }
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'score-keypad-next';
  next.textContent = 'Switch team';
  next.addEventListener('click', () => {
    const field = fields[active === fields[0] ? 1 : 0];
    field.focus();
  });
  panel.append(help, status, grid, next);
  fields[0].closest('.final-score-grid, .edit-game-grid').after(panel);
  for (const field of fields) {
    field.readOnly = true;
    field.inputMode = 'none';
    field.setAttribute('aria-describedby', help.id);
    field.addEventListener('focus', () => { select(field); field.select(); });
    field.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      if (/^[0-9]$/.test(event.key)) { event.preventDefault(); enter(event.key); }
      else if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault(); enter(event.key.toLowerCase());
      }
    });
  }
  scoreKeypadControllers.set(modal, { reset() {
    select(fields[0]);
    fields[0].setSelectionRange(0, fields[0].value.length);
  }});
  select(fields[0]);
}
