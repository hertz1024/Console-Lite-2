const form = document.getElementById('connect');
const address = document.getElementById('address');
const status = document.getElementById('status');
const submit = document.getElementById('submit');

window.cloudConnection.current().then(({ endpoint, problem }) => {
  address.value = endpoint ?? '';
  status.textContent = problem ?? '';
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  submit.disabled = true;
  status.textContent = '';
  try {
    const problem = await window.cloudConnection.connect(address.value);
    if (problem) status.textContent = problem;
  } finally {
    submit.disabled = false;
  }
});
