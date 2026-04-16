require("dotenv").config();

const express = require("express");
const twilio = require("twilio");
const { insertAppointment, pool } = require("./db");

const app = express();
const port = process.env.PORT || 3000;
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;

const { VoiceResponse } = twilio.twiml;

const REQUIRED_ENV_VARS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_PHONE_NUMBER",
  "BASE_URL",
  "DB_HOST",
  "DB_USER",
  "DB_PASSWORD",
  "DB_NAME",
  "DB_PORT"
];
const QUESTIONS = {
  ASK_NAME: "What is your name?",
  ASK_DOCTOR: "Which doctor do you want?",
  ASK_DATE: "What date?",
  ASK_TIME: "What time?"
};

const STEP_ORDER = {
  ASK_NAME: "ASK_DOCTOR",
  ASK_DOCTOR: "ASK_DATE",
  ASK_DATE: "ASK_TIME",
  ASK_TIME: "CONFIRMATION"
};
const E164_PHONE_REGEX = /^\+[1-9]\d{7,14}$/;
const CALL_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_CALL_REQUESTS_PER_WINDOW = 5;
const callRequestLog = new Map();
const MONTH_NAME_TO_NUMBER = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
  "जानेवारी": "01",
  "फेब्रुवारी": "02",
  "मार्च": "03",
  "एप्रिल": "04",
  "मे": "05",
  "जून": "06",
  "जुलै": "07",
  "ऑगस्ट": "08",
  "सप्टेंबर": "09",
  "ऑक्टोबर": "10",
  "नोव्हेंबर": "11",
  "डिसेंबर": "12"
};

function validateEnv() {
  const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`
    );
  }
}

function encodeState(state) {
  return new URLSearchParams(state).toString();
}

function getBaseUrl(req) {
  const protocol = req.get("x-forwarded-proto") || req.protocol;
  return `${protocol}://${req.get("host")}`;
}

function buildActionUrl(req, step, state = {}, retry = false) {
  const query = encodeState({ step, retry: String(retry), ...state });
  return `${getBaseUrl(req)}/process?${query}`;
}

function getVoiceOptions() {
  return {
    language: "en-IN",
    voice: "Google.en-IN-Wavenet-A"
  };
}

function sayMessage(response, message) {
  response.say(getVoiceOptions(), message);
}

function gatherSpeech(req, response, message, step, state = {}, retry = false) {
  const gather = response.gather({
    input: "speech",
    action: buildActionUrl(req, step, state, retry),
    method: "POST",
    speechTimeout: "auto",
    enhanced: true,
    language: "en-IN",
    speechModel: "phone_call"
  });

  gather.say(getVoiceOptions(), message);
  response.redirect(
    {
      method: "POST"
    },
    buildActionUrl(req, step, state, true)
  );
}

function normalizeSpeechResult(body) {
  return (body.SpeechResult || "").trim();
}

function respondWithQuestion(req, step, state = {}, retry = false) {
  const response = new VoiceResponse();
  const prompt = retry
    ? `I did not catch that. ${QUESTIONS[step]}`
    : QUESTIONS[step];

  gatherSpeech(req, response, prompt, step, state, retry);
  return response;
}

function extractState(query) {
  return {
    name: query.name || "",
    doctor: query.doctor || "",
    date: query.date || "",
    time: query.time || ""
  };
}

function handleEmptySpeech(req, step, state, retry) {
  const response = new VoiceResponse();

  if (retry) {
    sayMessage(response, "Sorry, I could not understand your response.");
    sayMessage(response, "Please call again later.");
    response.hangup();
    return response;
  }

  return respondWithQuestion(req, step, state, true);
}

function parsePositiveInteger(value, fallback) {
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }

  return parsed;
}

function isValidE164PhoneNumber(value) {
  return typeof value === "string" && E164_PHONE_REGEX.test(value.trim());
}

function isAllowedByRateLimit(key) {
  const now = Date.now();
  const requests = callRequestLog.get(key) || [];
  const activeRequests = requests.filter(
    (timestamp) => now - timestamp < CALL_RATE_LIMIT_WINDOW_MS
  );

  if (activeRequests.length >= MAX_CALL_REQUESTS_PER_WINDOW) {
    callRequestLog.set(key, activeRequests);
    return false;
  }

  activeRequests.push(now);
  callRequestLog.set(key, activeRequests);
  return true;
}

function normalizeDigits(value) {
  return String(value || "")
    .replace(/[०-९]/g, (digit) => String("०१२३४५६७८९".indexOf(digit)))
    .replace(/\s+/g, " ")
    .trim();
}

function padTwoDigits(value) {
  return String(value).padStart(2, "0");
}

function isValidIsoDateParts(year, month, day) {
  const isoDate = `${year}-${month}-${day}`;
  const parsed = new Date(`${isoDate}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === isoDate;
}

function normalizeAppointmentDate(value) {
  const raw = normalizeDigits(value);

  if (!raw) {
    return null;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }

  const slashOrDashMatch = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);

  if (slashOrDashMatch) {
    const [, dayInput, monthInput, yearInput] = slashOrDashMatch;
    const year = yearInput.length === 2 ? `20${yearInput}` : yearInput;
    const month = padTwoDigits(monthInput);
    const day = padTwoDigits(dayInput);

    return isValidIsoDateParts(year, month, day) ? `${year}-${month}-${day}` : null;
  }

  const spacedDateMatch = raw.match(/^(\d{1,2})\s+(\d{1,2})\s+(\d{2,4})$/);

  if (spacedDateMatch) {
    const [, dayInput, monthInput, yearInput] = spacedDateMatch;
    const year = yearInput.length === 2 ? `20${yearInput}` : yearInput;
    const month = padTwoDigits(monthInput);
    const day = padTwoDigits(dayInput);

    return isValidIsoDateParts(year, month, day) ? `${year}-${month}-${day}` : null;
  }

  const dayMonthMatch = raw.match(/^(\d{1,2})\s+([^\s]+)(?:\s+(\d{4,5}))?$/);

  if (dayMonthMatch) {
    const [, dayInput, monthName, yearInput] = dayMonthMatch;
    const month = MONTH_NAME_TO_NUMBER[monthName.toLowerCase()];
    const day = padTwoDigits(dayInput);
    const inferredYear = yearInput
      ? yearInput.length > 4
        ? yearInput.slice(0, 4)
        : yearInput
      : null;

    if (!month) {
      return null;
    }

    if (!inferredYear || !isValidIsoDateParts(inferredYear, month, day)) {
      return null;
    }

    return `${inferredYear}-${month}-${day}`;
  }

  return null;
}

function normalizeAppointmentTime(value) {
  const raw = normalizeDigits(value)
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/\b(o'?clock|oclock|clock)\b/g, "")
    .replace(/क्लॉक/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!raw) {
    return null;
  }

  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(raw)) {
    const [hourInput, minuteInput] = raw.split(":");
    const hour = Number.parseInt(hourInput, 10);
    const minute = Number.parseInt(minuteInput, 10);

    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return null;
    }

    return `${padTwoDigits(hour)}:${padTwoDigits(minute)}`;
  }

  if (/^\d{1,2}$/.test(raw)) {
    return null;
  }

  const daytimeMatch = raw.match(/^(morning|afternoon|evening|night)\s+(\d{1,2})(?::(\d{1,2}))?$/);

  if (daytimeMatch) {
    let [, period, hourInput, minuteInput = "00"] = daytimeMatch;
    let hour = Number.parseInt(hourInput, 10);
    const minute = Number.parseInt(minuteInput, 10);

    if (Number.isNaN(hour) || Number.isNaN(minute) || minute < 0 || minute > 59) {
      return null;
    }

    if (period === "afternoon" && hour < 12) {
      hour += 12;
    }

    if ((period === "evening" || period === "night") && hour < 12) {
      hour += 12;
    }

    if (hour < 0 || hour > 23) {
      return null;
    }

    return `${padTwoDigits(hour)}:${padTwoDigits(minute)}`;
  }

  const timeMatch = raw.match(/^(\d{1,2})(?::(\d{1,2}))?\s*(am|pm)?$/);

  if (!timeMatch) {
    return null;
  }

  let [, hourInput, minuteInput = "00", meridiem] = timeMatch;
  let hour = Number.parseInt(hourInput, 10);
  const minute = Number.parseInt(minuteInput, 10);

  if (!meridiem) {
    return null;
  }

  if (Number.isNaN(hour) || Number.isNaN(minute) || minute < 0 || minute > 59) {
    return null;
  }

  if (meridiem === "pm" && hour < 12) {
    hour += 12;
  }

  if (meridiem === "am" && hour === 12) {
    hour = 0;
  }

  if (hour < 0 || hour > 23) {
    return null;
  }

  return `${padTwoDigits(hour)}:${padTwoDigits(minute)}`;
}

app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.post("/voice", (req, res) => {
  const response = new VoiceResponse();

  sayMessage(response, "Hello, welcome to hospital assistant.");
  gatherSpeech(req, response, QUESTIONS.ASK_NAME, "ASK_NAME");

  res.type("text/xml").send(response.toString());
});

app.post("/process", async (req, res) => {
  const step = req.query.step;
  const retry = req.query.retry === "true";
  const state = extractState(req.query);
  const speech = normalizeSpeechResult(req.body);

  if (!step || !QUESTIONS[step]) {
    const response = new VoiceResponse();
    sayMessage(response, "Invalid request.");
    response.hangup();
    return res.type("text/xml").send(response.toString());
  }

  if (!speech) {
    const response = handleEmptySpeech(req, step, state, retry);
    return res.type("text/xml").send(response.toString());
  }

  const updatedState = { ...state };

  if (step === "ASK_NAME") {
    updatedState.name = speech;
    const response = respondWithQuestion(req, "ASK_DOCTOR", updatedState);
    return res.type("text/xml").send(response.toString());
  }

  if (step === "ASK_DOCTOR") {
    updatedState.doctor = speech;
    const response = respondWithQuestion(req, "ASK_DATE", updatedState);
    return res.type("text/xml").send(response.toString());
  }

  if (step === "ASK_DATE") {
    updatedState.date = speech;
    const response = respondWithQuestion(req, "ASK_TIME", updatedState);
    return res.type("text/xml").send(response.toString());
  }

  if (step === "ASK_TIME") {
    updatedState.time = speech;

    const sanitizedState = {
      name: (updatedState.name || "").trim(),
      doctor: (updatedState.doctor || "").trim(),
      date: (updatedState.date || "").trim(),
      time: (updatedState.time || "").trim()
    };
    const normalizedAppointmentDate = normalizeAppointmentDate(sanitizedState.date);
    const normalizedAppointmentTime = normalizeAppointmentTime(sanitizedState.time);
    const response = new VoiceResponse();
    const patientName = sanitizedState.name || "patient";
    const hasAllFields =
      sanitizedState.name &&
      sanitizedState.doctor &&
      normalizedAppointmentDate &&
      normalizedAppointmentTime;

    try {
      if (hasAllFields) {
        await insertAppointment({
          patientName: sanitizedState.name,
          doctorName: sanitizedState.doctor,
          appointmentDate: normalizedAppointmentDate,
          appointmentTime: `${normalizedAppointmentTime}:00`
        });

        sayMessage(
          response,
          `Thank you ${patientName}, your appointment with ${sanitizedState.doctor} on ${sanitizedState.date} at ${sanitizedState.time} is confirmed.`
        );
        sayMessage(
          response,
          "Thank you for calling hospital. Have a good day."
        );
      } else {
        console.error(
          "[Appointment Insert] Skipped insert because appointment data is incomplete or invalid."
        );
        console.error("[Appointment Insert] Raw appointment payload:", sanitizedState);
        console.error(
          "[Appointment Insert] Normalized values:",
          {
            appointmentDate: normalizedAppointmentDate,
            appointmentTime: normalizedAppointmentTime
          }
        );

        sayMessage(
          response,
          `Thank you ${patientName}, your appointment request has been received.`
        );
        sayMessage(response, "Our team will confirm it shortly.");
        sayMessage(
          response,
          "Thank you for calling hospital. Have a good day."
        );
      }

      response.hangup();
      return res.type("text/xml").send(response.toString());
    } catch (error) {
      console.error("[Appointment Insert] Failed to save appointment.");
      console.error(
        `[Appointment Insert] Reason: ${error.message || "Unknown database error"}`
      );
      console.error(
        `[Appointment Insert] Error Code: ${error.code || "N/A"}`
      );
      console.error(
        `[Appointment Insert] Error Detail: ${error.detail || "N/A"}`
      );
      console.error(
        `[Appointment Insert] Error Constraint: ${error.constraint || "N/A"}`
      );
      console.error("[Appointment Insert] Appointment Payload:", sanitizedState);
      console.error(error);

      sayMessage(
        response,
        `Thank you ${patientName}, your appointment request has been received.`
      );
      sayMessage(response, "Our team will confirm it shortly.");
      sayMessage(
        response,
        "Thank you for calling hospital. Have a good day."
      );
      response.hangup();
      return res.type("text/xml").send(response.toString());
    }
  }

  const response = new VoiceResponse();
  sayMessage(response, "Invalid request.");
  response.hangup();
  return res.type("text/xml").send(response.toString());
});

app.get("/appointments", async (req, res) => {
  const page = parsePositiveInteger(req.query.page, 1);
  const limit = parsePositiveInteger(req.query.limit, 10);
  const sort = req.query.sort === "asc" ? "asc" : "desc";

  if (page === null || limit === null || limit > 100) {
    return res.status(400).json({
      success: false,
      error: "Invalid query parameters"
    });
  }

  const offset = (page - 1) * limit;
  const orderDirection = sort === "asc" ? "ASC" : "DESC";

  console.info(
    `[GET /appointments] page=${page} limit=${limit} sort=${orderDirection}`
  );

  try {
    const dataQuery = `
      SELECT
        id,
        patient_name,
        doctor_name,
        appointment_date,
        appointment_time
      FROM appointments
      ORDER BY appointment_date ${orderDirection}, appointment_time ${orderDirection}, id ${orderDirection}
      LIMIT $1 OFFSET $2
    `;

    const totalQuery = "SELECT COUNT(*)::int AS total FROM appointments";

    const [appointmentsResult, totalResult] = await Promise.all([
      pool.query(dataQuery, [limit, offset]),
      pool.query(totalQuery)
    ]);

    return res.json({
      success: true,
      data: appointmentsResult.rows,
      pagination: {
        page,
        limit,
        total: totalResult.rows[0].total
      }
    });
  } catch (error) {
    console.error("[GET /appointments] Database error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Something went wrong"
    });
  }
});

app.post("/make-call", async (req, res) => {
  const to = typeof req.body?.to === "string" ? req.body.to.trim() : "";
  const requesterKey = req.ip || "unknown";

  if (!to) {
    return res.status(400).json({
      success: false,
      error: "Phone number is required"
    });
  }

  if (!isValidE164PhoneNumber(to)) {
    return res.status(400).json({
      success: false,
      error: "Invalid phone number"
    });
  }

  if (!isAllowedByRateLimit(requesterKey)) {
    return res.status(429).json({
      success: false,
      error: "Too many call requests. Please try again later."
    });
  }

  try {
    const twilioClient = app.locals.twilioClient;
    const call = await twilioClient.calls.create({
      to,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `${process.env.BASE_URL.replace(/\/+$/, "")}/voice`,
      method: "POST"
    });

    console.info(`[POST /make-call] to=${to} callSid=${call.sid}`);

    return res.status(200).json({
      success: true,
      message: "Call initiated successfully",
      callSid: call.sid
    });
  } catch (error) {
    console.error(`[POST /make-call] Failed for to=${to}:`, error.message);

    return res.status(500).json({
      success: false,
      error: "Failed to initiate call"
    });
  }
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

try {
  validateEnv();
  app.locals.twilioClient = twilio(accountSid, authToken);
  app.locals.dbPool = pool;
  app.listen(port, () => {
    console.log(`Server listening on port ${port}`);
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
