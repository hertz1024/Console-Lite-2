const form = document.getElementById('connect');
const address = document.getElementById('address');
const status = document.getElementById('status');
const submit = document.getElementById('submit');

window.cloudConnection.current().then((info) => {
  address.value = info?.endpoint ?? info?.defaultOrigin ?? '';
  status.textContent = info?.problem ?? '';
}).catch(() => {
  status.textContent = '无法读取连接设置，请手动输入服务器地址。';
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  submit.disabled = true;
  status.textContent = '';
  try {
    const problem = await window.cloudConnection.connect(address.value);
    if (problem) status.textContent = problem;
  } catch {
    status.textContent = '连接服务器时出现意外错误，请重试。';
  } finally {
    submit.disabled = false;
  }
});
