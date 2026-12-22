const form = document.getElementById('connect');
const address = document.getElementById('address');
const status = document.getElementById('status');
const submit = document.getElementById('submit');
const useDefault = document.getElementById('use-default');
let defaultOrigin = '';

function syncDefaultButton() {
  if (!useDefault) return;
  useDefault.hidden = !defaultOrigin || address.value.trim() === defaultOrigin;
}

async function runConnect(target, statusText = '') {
  submit.disabled = true;
  status.textContent = statusText;
  try {
    const problem = await window.cloudConnection.connect(target);
    if (problem) status.textContent = problem;
    else if (statusText) status.textContent = '';
  } catch {
    status.textContent = '连接服务器时出现意外错误，请重试。';
  } finally {
    submit.disabled = false;
  }
}

window.cloudConnection.current().then((info) => {
  defaultOrigin = info?.defaultOrigin || '';
  address.value = info?.endpoint || defaultOrigin || '';
  status.textContent = info?.problem ?? '';
  syncDefaultButton();
  if (info?.autoConnect) void runConnect(info.autoConnect, '正在连接服务器，请稍候。');
}).catch(() => {
  status.textContent = '无法读取连接设置，请手动输入服务器地址。';
});

address.addEventListener('input', syncDefaultButton);
useDefault?.addEventListener('click', () => {
  if (!defaultOrigin) return;
  address.value = defaultOrigin;
  status.textContent = '';
  syncDefaultButton();
  address.focus();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  await runConnect(address.value);
});
