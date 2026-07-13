 import "dotenv/config";
import express from "express";
import cors from "cors";
import { MemWal } from "@mysten-incubation/memwal";

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

const requiredVariables = [
  "MEMWAL_PRIVATE_KEY",
  "MEMWAL_ACCOUNT_ID",
  "MEMWAL_SERVER_URL",
  "OPENROUTER_API_KEY",
];

const missingVariables = requiredVariables.filter(
  (name) => !process.env[name]
);

if (missingVariables.length > 0) {
  console.error(
    `Missing environment variables: ${missingVariables.join(", ")}`
  );

  process.exit(1);
}

const memwal = MemWal.create({
  key: process.env.MEMWAL_PRIVATE_KEY,
  accountId: process.env.MEMWAL_ACCOUNT_ID,
  serverUrl: process.env.MEMWAL_SERVER_URL,
  namespace: process.env.MEMWAL_NAMESPACE || "default",
});

const OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL || "openrouter/free";

const CHAINKEEPER_PROMPT = `
You are ChainKeeper, an AI memory companion for Web3 gamers.

Your purpose is to help players make better gaming and content decisions by
using their persistent gaming memories.

Rules:

1. Use the supplied Walrus memories when they are relevant.
2. Never claim to remember information that is not supplied.
3. Do not repeat the same memory.
4. Give direct, practical answers in simple English.
5. Keep most answers between 80 and 160 words.
6. Do not invent current game activity, release status, reward amounts,
   prices, partnerships, player numbers, or token information.
7. If current information is required but unavailable, clearly state that it
   must be verified.
8. Never request or store private keys, seed phrases, passwords, OTPs,
   recovery phrases, or API keys.
9. Connect recommendations to the player's preferred genres, available time,
   previous gaming experience, and creator goals.
10. Give one clear next action when appropriate.
11. Answer as a normal text-based assistant. Do not ask to use tools or
    functions.
`.trim();

function cleanText(value, maxLength = 4000) {
  if (typeof value !== "string") {
    return "";
  }

  return value.trim().slice(0, maxLength);
}

function normalizeText(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function containsSensitiveInformation(text) {
  const lowerText = text.toLowerCase();

  const sensitiveTerms = [
    "private key",
    "seed phrase",
    "recovery phrase",
    "password",
    "secret key",
    "api key",
    "authentication code",
    "otp",
  ];

  return sensitiveTerms.some((term) =>
    lowerText.includes(term)
  );
}

function shouldRemember(text) {
  if (containsSensitiveInformation(text)) {
    return false;
  }

  const lowerText = text.toLowerCase();

  const durableSignals = [
    "i prefer",
    "i like",
    "i love",
    "i usually",
    "my goal",
    "i want to become",
    "i started playing",
    "i play",
    "i joined",
    "i struggle",
    "i stopped playing",
    "i completed",
    "i reached",
    "i am interested",
    "i'm interested",
    "my favorite",
    "my favourite",
  ];

  return durableSignals.some((signal) =>
    lowerText.includes(signal)
  );
}

function deduplicateMemories(items = [], limit = 5) {
  const seen = new Set();
  const unique = [];

  const sortedItems = [...items].sort((a, b) => {
    const distanceA =
      typeof a?.distance === "number"
        ? a.distance
        : Number.MAX_VALUE;

    const distanceB =
      typeof b?.distance === "number"
        ? b.distance
        : Number.MAX_VALUE;

    return distanceA - distanceB;
  });

  for (const item of sortedItems) {
    if (!item?.text) {
      continue;
    }

    const normalized = normalizeText(item.text);

    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    unique.push(item);

    if (unique.length >= limit) {
      break;
    }
  }

  return unique;
}

async function recallMemories(query) {
  const result = await memwal.recall({
    query,
    limit: 8,
  });

  return deduplicateMemories(
    result?.results || [],
    5
  );
}

async function storeMemory(text) {
  const job = await memwal.rememberAsync(text);

  const completed =
    await memwal.waitForRememberJob(job.job_id);

  return {
    job,
    completed,
  };
}

function buildMemoryContext(memories) {
  if (!memories.length) {
    return "No relevant Walrus memories were found.";
  }

  return memories
    .map(
      (memory, index) =>
        `${index + 1}. ${memory.text}`
    )
    .join("\n");
}

function getOpenRouterError(data, rawText, status) {
  return (
    data?.error?.metadata?.raw ||
    data?.error?.metadata?.provider_error ||
    data?.error?.message ||
    data?.message ||
    rawText ||
    `OpenRouter returned HTTP ${status}`
  );
}

async function generateOpenRouterReply(
  message,
  memories
) {
  const memoryContext =
    buildMemoryContext(memories);

  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, 60000);

  try {
    const response = await fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",

        headers: {
          Authorization:
            `Bearer ${process.env.OPENROUTER_API_KEY}`,

          "Content-Type": "application/json",

          "HTTP-Referer":
            `http://localhost:${PORT}`,

          "X-OpenRouter-Title":
            "ChainKeeper",
        },

        signal: controller.signal,

        body: JSON.stringify({
          model: OPENROUTER_MODEL,

          messages: [
            {
              role: "system",
              content: CHAINKEEPER_PROMPT,
            },
            {
              role: "system",
              content:
                `Relevant Walrus memories:\n${memoryContext}`,
            },
            {
              role: "user",
              content: message,
            },
          ],

          temperature: 0.6,
          max_tokens: 350,
        }),
      }
    );

    const rawText = await response.text();

    let data = null;

    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(
        `OpenRouter returned invalid JSON: ${rawText}`
      );
    }

    if (!response.ok || data?.error) {
      throw new Error(
        getOpenRouterError(
          data,
          rawText,
          response.status
        )
      );
    }

    const reply =
      data?.choices?.[0]?.message?.content?.trim();

    if (!reply) {
      throw new Error(
        "OpenRouter returned an empty response."
      );
    }

    return {
      reply,
      model:
        data.model || OPENROUTER_MODEL,
      usage: data.usage || null,
    };
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(
        "OpenRouter request timed out after 60 seconds."
      );
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function createFallbackReply(memories) {
  if (!memories.length) {
    return (
      "I do not have enough gaming history to personalize this answer yet. " +
      "Tell me your preferred genre, available playtime, one game you enjoyed, " +
      "and your main gaming or creator goal."
    );
  }

  const context = memories
    .slice(0, 2)
    .map((memory) => memory.text)
    .join(" ");

  return (
    `I checked your Walrus gaming memory. ${context} ` +
    "Based on this history, focus on games that match your preferred genre, " +
    "fit your available time, and give you enough depth to create useful content. " +
    "Your next action is to choose one game and test it consistently for seven days."
  );
}

/*
  Health endpoint
*/

app.get("/api/health", async (req, res) => {
  try {
    const health = await memwal.health();

    res.json({
      success: true,
      health,
      openRouterConfigured:
        Boolean(
          process.env.OPENROUTER_API_KEY
        ),
      model: OPENROUTER_MODEL,
    });
  } catch (error) {
    console.error(
      "Health error:",
      error
    );

    res.status(500).json({
      success: false,
      error:
        "Walrus Memory health check failed.",
      details: error.message,
    });
  }
});

/*
  Store memory endpoint
*/

app.post(
  "/api/remember",
  async (req, res) => {
    try {
      const memory = cleanText(
        req.body?.memory
      );

      if (!memory) {
        return res.status(400).json({
          success: false,
          error:
            "Memory text is required.",
        });
      }

      if (
        containsSensitiveInformation(memory)
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Sensitive information cannot be stored.",
        });
      }

      const stored =
        await storeMemory(memory);

      res.json({
        success: true,
        message:
          "Memory stored successfully on Walrus.",
        ...stored,
      });
    } catch (error) {
      console.error(
        "Remember error:",
        error
      );

      console.error(
        "Remember error cause:",
        error?.cause
      );

      res.status(500).json({
        success: false,
        error:
          "The memory could not be stored.",
        details: error.message,
      });
    }
  }
);

/*
  Recall endpoint
*/

app.post(
  "/api/recall",
  async (req, res) => {
    try {
      const query = cleanText(
        req.body?.query
      );

      if (!query) {
        return res.status(400).json({
          success: false,
          error:
            "Recall query is required.",
        });
      }

      const memories =
        await recallMemories(query);

      res.json({
        success: true,
        query,
        result: {
          results: memories,
          total: memories.length,
        },
      });
    } catch (error) {
      console.error(
        "Recall error:",
        error
      );

      console.error(
        "Recall error cause:",
        error?.cause
      );

      res.status(500).json({
        success: false,
        error:
          "Memories could not be recalled.",
        details: error.message,
      });
    }
  }
);

/*
  Full AI chat endpoint
*/

app.post("/api/chat", async (req, res) => {
  try {
    const message = cleanText(
      req.body?.message
    );

    if (!message) {
      return res.status(400).json({
        success: false,
        error:
          "A chat message is required.",
      });
    }

    if (
      containsSensitiveInformation(message)
    ) {
      return res.status(400).json({
        success: false,
        error:
          "Do not send private keys, seed phrases, passwords, OTPs, recovery phrases, or API keys.",
      });
    }

    let memories = [];
    let memorySaved = false;
    let storageResult = null;

    try {
      memories =
        await recallMemories(message);
    } catch (error) {
      console.error(
        "Chat recall warning:",
        error
      );
    }

    if (shouldRemember(message)) {
      try {
        storageResult =
          await storeMemory(message);

        memorySaved = true;
      } catch (error) {
        console.error(
          "Chat storage warning:",
          error
        );
      }
    }

    try {
      const ai =
        await generateOpenRouterReply(
          message,
          memories
        );

      return res.json({
        success: true,
        reply: ai.reply,
        model: ai.model,
        usage: ai.usage,
        memories,
        memorySaved,
        storageResult,
        usedFallback: false,
      });
    } catch (error) {
      console.error(
        "OpenRouter error:",
        error.message
      );

      return res.json({
        success: true,
        reply:
          createFallbackReply(memories),
        model: null,
        memories,
        memorySaved,
        storageResult,
        usedFallback: true,
        warning: error.message,
      });
    }
  } catch (error) {
    console.error(
      "Chat error:",
      error
    );

    res.status(500).json({
      success: false,
      error:
        "ChainKeeper could not process the message.",
      details: error.message,
    });
  }
});

/*
  Unknown API routes
*/

app.use("/api", (req, res) => {
  res.status(404).json({
    success: false,
    error: "API route not found.",
  });
});

/*
  Start server
*/

app.listen(PORT, async () => {
  console.log(
    `ChainKeeper running on http://localhost:${PORT}`
  );

  try {
    const health =
      await memwal.health();

    console.log(
      "Walrus Memory connected successfully."
    );

    console.log(health);

    console.log(
      `OpenRouter model: ${OPENROUTER_MODEL}`
    );
  } catch (error) {
    console.error(
      "Walrus Memory connection failed."
    );

    console.error(error);
  }
});