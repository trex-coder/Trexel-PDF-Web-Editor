const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
const SUPPORTED_MODELS = new Set([
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
  "gemini-2.5-flash-lite"
]);

module.exports = async function handler(req, res) {
  if (req.method === "GET") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(500).json({ error: { message: "Gemini is not configured. Set GEMINI_API_KEY in Vercel environment variables." } });
    try {
      const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100", {
        headers: { "x-goog-api-key": apiKey, "Accept": "application/json" }
      });
      const data = await response.json();
      if (!response.ok) return res.status(response.status).json(data);
      return res.status(200).json(data);
    } catch (error) {
      return res.status(502).json({ error: { message: "Could not reach Gemini model discovery." } });
    }
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: { message: "Method not allowed." } });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: { message: "Gemini is not configured. Set GEMINI_API_KEY in Vercel environment variables." } });
  }

  const { model, mode, system, messages } = req.body || {};
  if (!SUPPORTED_MODELS.has(model)) {
    return res.status(400).json({ error: { message: "Unsupported Gemini model." } });
  }
  if (!["ask", "edit", "agent"].includes(mode) || typeof system !== "string" || !Array.isArray(messages)) {
    return res.status(400).json({ error: { message: "Invalid Gemini request." } });
  }
  if (
    messages.length < 1 ||
    messages.length > 11 ||
    messages.some(message =>
      !message ||
      !["user", "assistant"].includes(message.role) ||
      typeof message.content !== "string"
    )
  ) {
    return res.status(400).json({ error: { message: "Invalid Gemini conversation." } });
  }

  const body = {
    model,
    input: messages
      .map(message => (message.role === "assistant" ? "Assistant" : "User") + ":\n" + message.content)
      .join("\n\n"),
    system_instruction: system,
    generation_config: { max_output_tokens: 1400 },
    store: false
  };
  if (mode !== "ask") {
    body.response_format = {
      type: "text",
      mime_type: "application/json",
      schema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          text: { type: "string" },
          formatting: {
            type: "object",
            properties: {
              bold: { type: "boolean" }, italic: { type: "boolean" },
              underline: { type: "boolean" }, strike: { type: "boolean" },
              align: { type: "string", enum: ["left", "center", "right"] },
              listStyle: { type: "string", enum: ["none", "bullet", "circle", "square", "dash", "check", "number", "letter", "roman"] },
              listIndent: { type: "number" },
              size: { type: "number" }, color: { type: "string" }, fontFamily: { type: "string" }
            }
          }
        },
        required: ["summary", "text"]
      }
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 80000);
  try {
    const response = await fetch(GEMINI_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      console.error("Gemini returned an unreadable response.", error);
      return res.status(502).json({ error: { message: "Gemini returned an unreadable response." } });
    }
    if (!response.ok) {
      const providerError = data && data.error;
      const message = typeof providerError === "string"
        ? providerError
        : providerError && providerError.message || data && data.message || JSON.stringify(data);
      console.error("Gemini API returned an error.", response.status, message);
      return res.status(response.status).json({ error: { message } });
    }
    return res.status(response.status).json(data);
  } catch (error) {
    console.error("Gemini request failed.", error);
    const message = error.name === "AbortError" ? "The Gemini request timed out." : "Could not reach Gemini.";
    return res.status(502).json({ error: { message } });
  } finally {
    clearTimeout(timer);
  }
};
