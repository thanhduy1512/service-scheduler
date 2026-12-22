// Demo client. The ids match src/db/seed.ts; a real client would fetch them from a catalog API.
const id = (n) => `00000000-0000-4000-8000-0000000000${n}`;
const CUSTOMER = id(11);
const TIMEZONE = "Europe/Berlin";
const DEALERSHIPS = [[id("01"), "Demo Motors North"], [id("02"), "Demo Motors South (no technicians)"]];
const VEHICLES = [
  { id: id(21), name: "Demo One", detail: "VIN ending 0001" },
  { id: id(22), name: "Demo Two", detail: "VIN ending 0002" },
];
const SERVICES = [
  { id: id(41), name: "Oil change", detail: "60 min · 2 technicians qualified", tone: "var(--oil)" },
  { id: id(42), name: "Battery check", detail: "30 min · 1 technician qualified", tone: "var(--battery)" },
];
const STORAGE_KEY = "appointment-ids";
const BOARD_REFRESH_MS = 4000;

const $ = (name) => document.getElementById(name);
const format = (options) => new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, ...options });
const time = format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayTime = format({ dateStyle: "medium", timeStyle: "short" });
const isoDay = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE });
const minutesOfDay = (instant) => toMinutes(time.format(new Date(instant)));
const toMinutes = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const label = (list, value) => list.find((item) => item.id === value)?.name ?? value;
const picked = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
const savedIds = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
const remember = (value) =>
  localStorage.setItem(STORAGE_KEY, JSON.stringify([value, ...savedIds().filter((v) => v !== value)].slice(0, 20)));

/** All page content is set as text, never as HTML. */
function element(tag, text, props = {}) {
  return Object.assign(document.createElement(tag), { textContent: text, ...props });
}

/** A headline, what to do next, and (for errors) a short reference that support can search the logs for. */
function show(title, detail = "", { isError = false, problem } = {}) {
  const message = $("message");
  message.replaceChildren(element("strong", title));
  if (detail) message.append(element("span", detail));
  if (problem?.requestId) {
    message.append(element("small", `Reference ${problem.requestId.slice(0, 8)}`, { title: problem.requestId }));
  }
  message.dataset.code = problem?.code ?? "";
  message.classList.toggle("error", isError);
  message.hidden = false;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const body = response.status === 204 ? null : await response.json();
  if (!response.ok) throw Object.assign(new Error(body.detail), { problem: body });
  return body;
}

// Plain words for the API's stable error codes. The codes themselves are not shown to people.
const FRIENDLY = {
  VEHICLE_ALREADY_BOOKED: ["This car is already booked then", "It has an appointment at that time. Pick another time or the other car."],
  NO_CAPACITY: ["That time is full", "Please pick another time."],
  OUTSIDE_OPENING_HOURS: ["We're closed then", "Pick a time that finishes within opening hours."],
  START_IN_PAST: ["That time has passed", "Pick a later time."],
  ALREADY_CANCELLED: ["Already cancelled", "This appointment was cancelled earlier, so there is nothing more to do."],
  TOO_MUCH_CONTENTION: ["Lots of people are booking right now", "Please try again in a moment."],
  NOT_FOUND: ["We couldn't find that", "Reload the page and try again."],
};

function explain(error) {
  const p = error.problem;
  if (!p) return ["We can't reach the server", "Check your connection and try again."];
  const [title, detail] = FRIENDLY[p.code] ?? ["Something went wrong", "Please try again."];
  if (p.code !== "NO_CAPACITY") return [title, detail];
  const missing = [p.bayAvailable === false && "no service bay", p.technicianAvailable === false && "no qualified technician"]
    .filter(Boolean).join(" and ");
  return [title, missing ? `There is ${missing} free. ${detail}` : detail];
}

const showError = (error) => show(...explain(error), { isError: true, problem: error.problem });

const requestBody = (vehicleId, startTime) => JSON.stringify({
  dealershipId: $("dealership").value,
  customerId: CUSTOMER,
  vehicleId,
  serviceTypeId: picked("service"),
  startTime,
});

let latestSearch = 0;
let openSlots = [];
async function loadSlots() {
  const search = ++latestSearch;
  const message = (text) => $("slots").replaceChildren(element("p", text, { className: "muted" }));
  openSlots = [];
  $("race").disabled = true;
  if (!$("date").value) return message("Pick a date.");
  const query = new URLSearchParams({
    dealershipId: $("dealership").value, serviceTypeId: picked("service"), date: $("date").value,
    vehicleId: picked("vehicle"),
  });
  try {
    const { slots } = await api(`/availability?${query}`);
    if (search !== latestSearch) return; // a newer selection is already loading
    openSlots = slots.filter((slot) => !slot.vehicleBusy);
    $("race").disabled = !openSlots.length;
    $("race").textContent = openSlots.length
      ? `Race both cars for ${time.format(new Date(openSlots[0].startTime))}`
      : "Race both cars";
    if (!slots.length) return message("Nothing free on this day.");
    const periods = [["Morning", 0, 12], ["Afternoon", 12, 17], ["Evening", 17, 24]];
    let order = 0;
    $("slots").replaceChildren(...periods.flatMap(([name, from, to]) => {
      const inPeriod = slots.filter((slot) => {
        const hour = minutesOfDay(slot.startTime) / 60;
        return hour >= from && hour < to;
      });
      if (!inPeriod.length) return [];
      const buttons = element("div", "");
      buttons.append(...inPeriod.map((slot) => {
        const button = element("button", time.format(new Date(slot.startTime)), { type: "button" });
        button.style.animationDelay = `${order++ * 15}ms`;
        if (slot.vehicleBusy) {
          Object.assign(button, { disabled: true, className: "busy", title: "This car is already booked then" });
        }
        button.addEventListener("click", () => book(slot, button));
        return button;
      }));
      const row = element("div", "", { className: "period" });
      row.append(element("h3", name), buttons);
      return [row];
    }));
    if (slots.some((slot) => slot.vehicleBusy)) {
      const car = label(VEHICLES, picked("vehicle"));
      $("slots").append(element("p", `Crossed-out times: ${car} already has an appointment then.`, { className: "muted" }));
    }
  } catch (error) {
    if (search !== latestSearch) return;
    $("slots").replaceChildren();
    showError(error);
  }
}

const drawn = new Set(); // appointment blocks already on screen, so only new ones animate
let latestBoard = 0;
async function loadBoard() {
  const board = ++latestBoard;
  if (!$("date").value) return $("board").replaceChildren();
  let day;
  try {
    day = await api(`/schedule?${new URLSearchParams({ dealershipId: $("dealership").value, date: $("date").value })}`);
  } catch {
    return; // the next refresh tries again; booking errors are reported where they happen
  }
  if (board !== latestBoard) return;

  const open = toMinutes(day.opensAt);
  const span = toMinutes(day.closesAt) - open;
  const percent = (minutes) => `${(minutes / span) * 100}%`;

  const hours = element("div", "", { className: "hours" });
  for (let minute = open; minute <= open + span; minute += 120) {
    const tick = element("span", `${String(minute / 60).padStart(2, "0")}:00`);
    tick.style.left = percent(minute - open);
    hours.append(tick);
  }
  const header = element("div", "", { className: "row" });
  header.append(element("span", ""), hours);

  const fresh = new Set();
  const rows = (resources, key) => resources.map((resource) => {
    const track = element("div", "", { className: "track" });
    for (const a of day.appointments.filter((item) => item[key] === resource.id)) {
      // Half-hour blocks are too narrow for words; the tooltip and the service cards' colours name them.
      const short = minutesOfDay(a.endTime) - minutesOfDay(a.startTime) < 45;
      const block = element("div", short ? "⚡" : a.serviceName, {
        className: `block${a.serviceName.startsWith("Battery") ? " battery" : ""}${short ? " short" : ""}`,
        title: `${a.serviceName}, ${time.format(new Date(a.startTime))} to ${time.format(new Date(a.endTime))}`,
      });
      block.style.left = percent(minutesOfDay(a.startTime) - open);
      block.style.width = percent(minutesOfDay(a.endTime) - minutesOfDay(a.startTime));
      if (drawn.has(a.id)) block.style.animation = "none";
      fresh.add(a.id);
      track.append(block);
    }
    const row = element("div", "", { className: "row" });
    row.append(element("span", resource.name), track);
    return row;
  });

  $("board").replaceChildren(
    header,
    element("div", "Service bays", { className: "group" }), ...rows(day.bays, "bayId"),
    element("div", "Technicians", { className: "group" }), ...rows(day.technicians, "technicianId"),
  );
  fresh.forEach((value) => drawn.add(value));

  const booked = day.appointments.reduce((sum, a) => sum + minutesOfDay(a.endTime) - minutesOfDay(a.startTime), 0);
  const capacity = day.bays.length * span;
  $("load").textContent = `${day.appointments.length} booked · bays ${capacity ? Math.round((booked / capacity) * 100) : 0}% full`;
}

const refresh = () => Promise.all([loadSlots(), loadBoard(), loadAppointments()]);

// Keys of bookings that got no definite answer. Reusing one means the server cannot book twice.
const unanswered = new Map();
const RETRY_DELAYS_MS = [500, 1500];

/** Sends a booking, retrying while we cannot tell whether the server made it. */
async function submitBooking(body) {
  const key = unanswered.get(body) ?? crypto.randomUUID();
  unanswered.set(body, key);
  for (let attempt = 0; ; attempt++) {
    try {
      const appointment = await api("/appointments", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      });
      unanswered.delete(body);
      return appointment;
    } catch (error) {
      if (error.problem && error.problem.status < 500) {
        unanswered.delete(body); // a definite "no"
        throw error;
      }
      if (attempt === RETRY_DELAYS_MS.length) throw Object.assign(error, { unknownOutcome: true });
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function book(slot, button) {
  button.disabled = true;
  try {
    const appointment = await submitBooking(requestBody(picked("vehicle"), slot.startTime));
    remember(appointment.id);
    show(`Confirmed for ${dayTime.format(new Date(appointment.startTime))}.`);
  } catch (error) {
    if (error.unknownOutcome) {
      // Keep this time on screen: clicking it again reuses the key and finds any booking made.
      button.disabled = false;
      return show("No answer from the server", "Click the same time again to check. It will not book twice.", { isError: true });
    }
    showError(error);
  }
  await refresh();
}

/** Books the same time for both cars at once, to show what the server allows. */
async function race() {
  const slot = openSlots[0];
  if (!slot) return;
  $("race").disabled = true;
  const results = await Promise.allSettled(VEHICLES.map((v) => submitBooking(requestBody(v.id, slot.startTime))));
  const lines = results.map((result, i) => {
    if (result.status === "rejected") return `✕ ${VEHICLES[i].name}: ${explain(result.reason).join(". ")}`;
    remember(result.value.id);
    return `✓ ${VEHICLES[i].name}: confirmed`;
  });
  show(`Both sent at once for ${time.format(new Date(slot.startTime))}.`, lines.join("\n"),
    { isError: results.every((r) => r.status === "rejected") });
  await refresh();
}

async function loadAppointments() {
  // Appointments that no longer exist (for example after a database reset) are skipped.
  const results = await Promise.allSettled(savedIds().map((value) => api(`/appointments/${value}`)));
  const items = results.filter((r) => r.status === "fulfilled").map(({ value: a }) => {
    const item = element("li", "", { className: a.status === "CANCELLED" ? "cancelled" : "" });
    item.append(element("span",
      `${dayTime.format(new Date(a.startTime))} · ${label(SERVICES, a.serviceTypeId)} · ${label(VEHICLES, a.vehicleId)}`));
    if (a.status === "CANCELLED") {
      item.append(element("em", "Cancelled", { className: "muted" }));
    } else {
      const cancel = element("button", "Cancel", { type: "button" });
      cancel.addEventListener("click", async () => {
        cancel.disabled = true;
        try {
          await api(`/appointments/${a.id}`, { method: "DELETE" });
          show("Appointment cancelled.");
        } catch (error) {
          showError(error);
        }
        await refresh();
      });
      item.append(cancel);
    }
    return item;
  });
  $("appointments").replaceChildren(...(items.length ? items : [element("li", "None yet.", { className: "muted" })]));
}

function cards(name, items) {
  $(name).append(...items.map((item, index) => {
    const card = element("label", "", { className: "card" });
    if (item.tone) card.style.setProperty("--tone", item.tone);
    const input = Object.assign(document.createElement("input"), { type: "radio", name, value: item.id, checked: index === 0 });
    card.append(element("strong", item.name), element("small", item.detail), input);
    return card;
  }));
}

function markDay() {
  for (const button of $("days").children) button.setAttribute("aria-pressed", String(button.value === $("date").value));
}

function changed() {
  $("message").hidden = true;
  markDay();
  loadSlots();
  loadBoard();
}

$("dealership").append(...DEALERSHIPS.map(([value, text]) => element("option", text, { value })));
cards("vehicle", VEHICLES);
cards("service", SERVICES);

// The next eight days, starting a week out.
const weekday = format({ weekday: "short" });
const dayOfMonth = format({ day: "numeric" });
for (let offset = 7; offset < 15; offset++) {
  const day = new Date(Date.now() + offset * 86_400_000);
  const button = element("button", "", { type: "button", value: isoDay.format(day) });
  button.append(element("small", weekday.format(day)), element("strong", dayOfMonth.format(day)));
  button.addEventListener("click", () => {
    $("date").value = button.value;
    changed();
  });
  $("days").append(button);
}
$("date").value = $("days").firstElementChild.value;
markDay();

$("dealership").addEventListener("change", changed);
$("search").addEventListener("change", changed);
$("search").addEventListener("submit", (event) => event.preventDefault());
$("race").addEventListener("click", race);
// Shows other people's bookings as they happen. Slots are left alone so buttons do not move under the pointer.
setInterval(() => document.hidden || loadBoard(), BOARD_REFRESH_MS);
refresh();
