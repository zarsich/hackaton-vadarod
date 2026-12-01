import { money } from './ui.js';

export function bindPaymentDialog({ mutate, returnFocus }) {
  const byId = id => document.getElementById(id);
  const dialog = byId('bank-dialog');
  const input = byId('sms-input');
  const confirm = byId('bank-confirm');
  const resend = byId('bank-resend');
  const close = byId('bank-close');
  const status = byId('bank-time');
  const alert = byId('bank-message');
  const codeRow = byId('bank-code-row');
  const codeText = byId('bank-code');
  const phone = byId('bank-phone');
  let id;
  let verification;
  let offset = 0;
  let timer;
  let working = false;

  function showError(text = '') {
    alert.textContent = text;
    alert.hidden = !text;
    input.setAttribute('aria-invalid', String(Boolean(text)));
  }

  function updateStatus() {
    if (!verification) return;
    const now = Date.now() + offset;
    const seconds = target => Math.ceil(Math.max(0, target - now) / 1000);
    const expiresIn = seconds(verification.expiresAt);
    const newSeriesIn = verification.sends >= 3 ? seconds(verification.retryAt) : 0;
    const resendIn = Math.max(newSeriesIn, seconds(verification.resendAt));
    const usable = expiresIn > 0 && verification.attempts > 0;
    confirm.disabled = working || !usable || input.value.length !== 6;
    resend.disabled = working || resendIn > 0;
    close.disabled = working;
    codeRow.hidden = !usable || !codeText.textContent;
    status.textContent = usable
      ? `Действует ещё ${Math.floor(expiresIn / 60)}:${String(expiresIn % 60).padStart(2, '0')}. Попыток: ${verification.attempts}.`
      : expiresIn ? 'Попытки закончились. Запросите новый код.' : 'Код истёк. Запросите новый.';
    resend.textContent = resendIn ? `Отправить код повторно (${resendIn} с)` : 'Отправить код повторно';
  }

  function apply(result) {
    if (!result?.verification) return;
    verification = result.verification;
    if (Number.isFinite(verification.serverTime)) offset = verification.serverTime - Date.now();
    phone.textContent = `Код отправлен на номер ${verification.phone}`;
    if (result.demoSms) {
      const { code } = result.demoSms;
      codeText.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
    }
    updateStatus();
  }

  async function perform(action) {
    if (working) return;
    showError();
    working = true;
    updateStatus();
    const body = { id, action };
    if (action === 'verify') body.code = input.value;
    try {
      const result = await mutate('payment', body, {
        scroll: action === 'verify',
        focusLast: action === 'verify',
        onError(message, details) {
          apply(details);
          showError(message);
          if (action === 'verify') input.select();
        },
        onSuccess(value) {
          if (action === 'verify' && value.payments[id]?.status === 'accepted') dialog.close('accepted');
        },
      });
      if (result && action === 'resend') {
        apply(result);
        input.value = '';
        input.focus();
      }
    } finally {
      working = false;
      updateStatus();
    }
  }

  input.addEventListener('input', () => {
    input.value = input.value.replace(/[^0-9]/gu, '').slice(0, 6);
    showError();
    updateStatus();
  });
  byId('bank-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!confirm.disabled) perform('verify');
  });
  resend.addEventListener('click', () => perform('resend'));
  close.addEventListener('click', () => dialog.close('closed'));
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!working) dialog.close('closed');
  });
  dialog.addEventListener('close', () => {
    clearInterval(timer);
    if (dialog.returnValue !== 'accepted') returnFocus(id);
    input.value = '';
    codeText.textContent = '';
    verification = null;
    id = null;
  });

  return {
    open(payment, result) {
      id = payment.id;
      codeText.textContent = '';
      byId('bank-recipient').replaceChildren(
        Object.assign(document.createElement('strong'), { textContent: money(payment.amount, payment.currency) }),
        document.createTextNode(` · ${payment.party}`),
      );
      input.value = '';
      showError();
      apply(result);
      dialog.showModal();
      input.focus();
      timer = setInterval(updateStatus, 1000);
    },
  };
}
