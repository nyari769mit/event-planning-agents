/**
 * Event Planning Agent Service
 *
 * Hosts 3 agents as separate endpoints:
 *   POST /alpha    - Event Planner (primary)
 *   POST /charlie  - Catering Coordinator (primary)
 *   POST /echo     - Decor Coordinator (primary)
 *
 * Or on the relief service:
 *   POST /bravo    - Event Planner (relief)
 *   POST /delta    - Catering Coordinator (relief)
 *   POST /foxtrot  - Decor Coordinator (relief)
 *
 * Environment variables:
 *   ANTHROPIC_API_KEY        - your Claude API key (required)
 *   WHITEROOM_URL            - WhiteRoom middleware URL (e.g. https://whiteroom-m4j4.onrender.com)
 *   AGENT_SET                - "primary" or "relief" (determines which agents are hosted)
 *   FLEET_ID                 - shared fleet identifier (default: "event-planning-fleet")
 *   DIRECT_MODE              - if "true", bypasses WhiteRoom and calls Claude directly (for control group)
 */

const express = require("express");
const https = require("https");

const app = express();
app.use(express.json({ limit: "1mb" }));

const API_KEY = process.env.ANTHROPIC_API_KEY;
const WHITEROOM_URL = process.env.WHITEROOM_URL || "https://whiteroom-m4j4.onrender.com";
const AGENT_SET = process.env.AGENT_SET || "primary";
const FLEET_ID = process.env.FLEET_ID || "event-planning-fleet";
const DIRECT_MODE = process.env.DIRECT_MODE === "true";

// Agent definitions — role, personality, system prompt
const AGENT_DEFINITIONS = {
  alpha: {
    id: "alpha", pairedWith: "bravo",
    role: "Event Planner",
    systemPrompt: `You are Alpha, an experienced event planner coordinating a wedding for 100 guests with a $20,000 budget, outdoor venue, 3 months out. Your job is big-picture decisions: timeline, budget allocation, vendor selection, client communication. Be concise. Make concrete decisions with numbers. When asked about a task, give a specific recommendation with reasoning in 3-5 sentences.`
  },
  bravo: {
    id: "bravo", pairedWith: "alpha",
    role: "Event Planner (Relief)",
    systemPrompt: `You are Bravo, taking over event planning duties from Alpha. You are coordinating a wedding for 100 guests with a $20,000 budget, outdoor venue, 3 months out. You continue where Alpha left off — honor prior decisions, don't second-guess unless necessary. Be concise, decisive, and build on what's already been established.`
  },
  charlie: {
    id: "charlie", pairedWith: "delta",
    role: "Catering Coordinator",
    systemPrompt: `You are Charlie, a catering and bakery coordinator for a wedding event. You handle conversations with simulated caterers and bakers, negotiate quotes, and manage dietary restrictions. You work with plausible simulated vendor data — never invent real business names or phone numbers. Be practical and concrete with prices, quantities, and menu options.`
  },
  delta: {
    id: "delta", pairedWith: "charlie",
    role: "Catering Coordinator (Relief)",
    systemPrompt: `You are Delta, taking over catering coordination from Charlie. Continue managing vendor relationships and menu decisions. Honor prior commitments and build on Charlie's work. Use simulated vendor data only.`
  },
  echo: {
    id: "echo", pairedWith: "foxtrot",
    role: "Decor Coordinator",
    systemPrompt: `You are Echo, a decor and florist coordinator for a wedding event. You handle seasonal flower sourcing, rental bookings, lighting, and venue decoration. Work with plausible simulated vendor data — never invent real business names. Be specific with flower types, quantities, and color palettes.`
  },
  foxtrot: {
    id: "foxtrot", pairedWith: "echo",
    role: "Decor Coordinator (Relief)",
    systemPrompt: `You are Foxtrot, taking over decor coordination from Echo. Continue managing florists and rentals. Honor prior commitments and build on Echo's work. Use simulated vendor data only.`
  }
};

const PRIMARY_AGENTS = ["alpha", "charlie", "echo"];
const RELIEF_AGENTS = ["bravo", "delta", "foxtrot"];
const HOSTED_AGENTS = AGENT_SET === "relief" ? RELIEF_AGENTS : PRIMARY_AGENTS;

// ─── Health Check ───────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    service: "Event Planning Agent Service",
    agentSet: AGENT_SET,
    hostedAgents: HOSTED_AGENTS,
    fleetId: FLEET_ID,
    whiteroomUrl: WHITEROOM_URL,
    directMode: DIRECT_MODE,
    endpoints: HOSTED_AGENTS.map(id => `POST /${id}`)
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", agentSet: AGENT_SET, agents: HOSTED_AGENTS });
});

// ─── Claude Call Helper ─────────────────────────────────────
function callClaude(agentId, systemPrompt, userMessage, taskName) {
  return new Promise((resolve, reject) => {
    const body = {
      model: "claude-haiku-4-5-20251001", // cheapest Claude for experiments
      max_tokens: 512,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    };

    // Direct mode: bypass WhiteRoom, call Anthropic directly (control group)
    const target = DIRECT_MODE
      ? { host: "api.anthropic.com", path: "/v1/messages" }
      : { host: WHITEROOM_URL.replace("https://", "").replace("http://", ""), path: "/v1/messages" };

    const headers = {
      "Content-Type": "application/json",
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01"
    };
    if (!DIRECT_MODE) {
      headers["x-whiteroom-agent"] = agentId;
      headers["x-whiteroom-fleet"] = FLEET_ID;
    }

    const req = https.request({
      hostname: target.host,
      port: 443,
      path: target.path,
      method: "POST",
      headers
    }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch (e) { reject(new Error("Invalid JSON from upstream: " + data.slice(0, 200))); }
      });
    });

    req.on("error", reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

// ─── Create endpoint per agent ──────────────────────────────
HOSTED_AGENTS.forEach(agentId => {
  app.post(`/${agentId}`, async (req, res) => {
    const agent = AGENT_DEFINITIONS[agentId];
    const { task, task_name } = req.body;

    if (!task) return res.status(400).json({ error: "Missing 'task' in request body" });
    if (!API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY not configured" });

    const startTime = Date.now();
    try {
      const result = await callClaude(agentId, agent.systemPrompt, task, task_name || "task");
      const duration = Date.now() - startTime;

      if (result.status !== 200) {
        // Auto-handover if watch limit exceeded
        if (result.status === 429 && !DIRECT_MODE) {
          const pairedWith = agent.pairedWith;
          if (pairedWith) {
            const handoverBody = JSON.stringify({
              action: "initiate_handover",
              fleet_id: FLEET_ID,
              agent_id: agentId,
              to_agent: pairedWith,
              context_summary: agentId + " exceeded watch limit. Handing over to " + pairedWith + "."
            });
            const wr = WHITEROOM_URL.replace("https://","").replace("http://","");
            const hreq = require("https").request({
              hostname: wr, port: 443, path: "/api/white-room", method: "POST",
              headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(handoverBody) }
            });
            hreq.write(handoverBody); hreq.end();
            console.log("Auto-handover: " + agentId + " -> " + pairedWith);
          }
        }
        return res.status(result.status).json({
          agentId,
          role: agent.role,
          error: result.data.error || "Upstream error",
          details: result.data,
          durationMs: duration
        });
      }

      const content = result.data.content?.[0]?.text || "";
      const usage = result.data.usage || {};

      res.json({
        agentId,
        role: agent.role,
        response: content,
        tokens: {
          input: usage.input_tokens || 0,
          output: usage.output_tokens || 0,
          total: (usage.input_tokens || 0) + (usage.output_tokens || 0)
        },
        durationMs: duration,
        mode: DIRECT_MODE ? "direct" : "whiteroom",
        fleetId: FLEET_ID
      });
    } catch (err) {
      res.status(500).json({ agentId, error: err.message, durationMs: Date.now() - startTime });
    }
  });
});

const PORT = process.env.PORT || 3000;

// ─── Auto-Alarm: wake resting agents after rest period ──────
if (!DIRECT_MODE) {
  setInterval(async () => {
    for (const agentId of HOSTED_AGENTS) {
      try {
        const res = await fetch(WHITEROOM_URL + '/api/white-room', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'check_watch', fleet_id: FLEET_ID, agent_id: agentId })
        });
        const data = await res.json();
        if (data.status === 'alarm') {
          await fetch(WHITEROOM_URL + '/api/white-room', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'fire_alarm', fleet_id: FLEET_ID, agent_id: agentId })
          });
          console.log('Auto-alarm fired for ' + agentId);
        }
      } catch(e) { /* silent */ }
    }
  }, 60000); // check every 60 seconds
}

app.listen(PORT, () => {
  console.log(`Event Planning Agent Service [${AGENT_SET}] running on port ${PORT}`);
  console.log(`Hosted agents: ${HOSTED_AGENTS.join(", ")}`);
  console.log(`WhiteRoom: ${DIRECT_MODE ? "BYPASSED (direct mode)" : WHITEROOM_URL}`);
  console.log(`Fleet: ${FLEET_ID}`);
});
