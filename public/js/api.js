export async function request(path, options) {
  const response = await fetch(path, options);
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(data.error?.message ?? 'Request failed.'), { status: response.status });
  }
  return data;
}

export function postJson(path, body) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function showMessage(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

export function roomForm(form, action) {
  const button = form.querySelector('button:not([type="button"])');
  const error = form.querySelector('.error');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    button.disabled = true;
    showMessage(error, '');
    const { code, name, password } = Object.fromEntries(new FormData(form));
    try {
      await action({ code: code?.trim().toUpperCase(), name, password });
    } catch (failure) {
      showMessage(error, failure.message);
    } finally {
      button.disabled = false;
    }
  });
}
