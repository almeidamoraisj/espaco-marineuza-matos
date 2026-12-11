const form = document.querySelector("#booking-form");
const service = document.querySelector("#booking-service");
const clientName = document.querySelector("#booking-name");
const clientPhone = document.querySelector("#booking-phone");
const date = document.querySelector("#booking-date");
const time = document.querySelector("#booking-time");
const status = document.querySelector("#booking-status");
const submit = form.querySelector("button");
let currentQuery;
let sending = false;
const directLink = document.querySelector("#booking-direct");

const studioClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Cuiaba",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function getStudioDate() {
  const parts = Object.fromEntries(
    studioClock.formatToParts(new Date()).map(({ type, value }) => [type, value]),
  );

  return `${parts.year}-${parts.month}-${parts.day}`;
}

function formatTime(minutes) {
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  const remainder = String(minutes % 60).padStart(2, "0");
  return `${hours}:${remainder}`;
}

async function showTimes() {
  currentQuery?.abort();
  const query = new AbortController();
  currentQuery = query;
  date.min = getStudioDate();
  time.replaceChildren(new Option("Escolha um horário", ""));
  time.disabled = true;
  submit.disabled = true;
  status.textContent = "";

  if (!service.value || !date.value) return;
  if (location.protocol === "file:") {
    status.textContent = "A consulta de horários estará disponível com a agenda online.";
    return;
  }

  const parameters = new URLSearchParams({ servico: service.value, data: date.value });
  status.textContent = "Consultando a agenda…";
  try {
    const response = await fetch(`/api/horarios?${parameters}`, { signal: query.signal });
    if (!response.ok) throw new Error();
    const { slots } = await response.json();
    if (query.signal.aborted) return;

    for (const start of slots) time.add(new Option(formatTime(start), start));
    time.disabled = slots.length === 0;
    status.textContent = slots.length ? "" : "Sem horários livres nessa data. Escolha outro dia.";
  } catch {
    if (!query.signal.aborted) {
      status.textContent = "A consulta está indisponível. Fale com o estúdio pelo WhatsApp.";
    }
  }
}

date.addEventListener("change", showTimes);
service.addEventListener("change", showTimes);
time.addEventListener("change", () => {
  submit.disabled = sending || !time.value;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sending || !service.value || !date.value || !time.value) return;
  if (!clientName.reportValidity() || !clientPhone.reportValidity()) return;

  const request = { service: service.value, day: date.value, start: Number(time.value),
    name: clientName.value.trim(), phone: clientPhone.value.replace(/\D/g, "") };
  sending = true;
  for (const field of [service, date, time, clientName, clientPhone, submit]) field.disabled = true;
  status.textContent = "Verificando se o horário continua livre…";

  try {
    const response = await fetch("/api/pedidos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (response.status === 409) {
      await showTimes();
      status.textContent = "Esse horário acabou de ficar indisponível. Escolha outro horário.";
      return;
    }
    if (!response.ok) throw new Error();

    const { code } = await response.json();
    const formattedDate = request.day.split("-").reverse().join("/");
    const message = `Olá! Gostaria de confirmar o agendamento ${code}.\nNome: ${request.name}\nWhatsApp: ${request.phone}\nProcedimento: ${request.service}\nData: ${formattedDate}\nHorário: ${formatTime(request.start)}.`;
    const destination = new URL(directLink.href);
    destination.searchParams.set("text", message);
    status.textContent = `Pedido ${code}. Horário reservado por 20 minutos para confirmação no WhatsApp.`;
    window.location.assign(destination.href);
  } catch {
    status.textContent = "Não foi possível fazer o pedido. Fale com o estúdio pelo WhatsApp.";
  } finally {
    sending = false;
    service.disabled = false;
    date.disabled = false;
    clientName.disabled = false;
    clientPhone.disabled = false;
    if (time.value) {
      time.disabled = false;
      submit.disabled = false;
    }
  }
});

showTimes();
form.hidden = false;
