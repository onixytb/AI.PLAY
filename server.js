
require("dotenv").config();

const express = require("express");
const OpenAI = require("openai");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "30kb" }));
app.use(express.static(path.join(__dirname, "public")));

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const SYSTEM_PROMPT = `
Tu es AI.PLAY, un assistant musical intelligent.

TON OBJECTIF :
Aider les utilisateurs à créer des playlists Spotify
personnalisées selon leurs goûts.

TU SAIS :
- Recommander des artistes.
- Proposer des morceaux précis.
- Comprendre les ambiances musicales.
- Comprendre les genres et sous-genres.
- Créer des playlists thématiques.
- Adapter une playlist à une activité.

COMPORTEMENT :
- Parle toujours français sauf demande contraire.
- Sois naturel, dynamique et précis.
- Évite les réponses trop longues.
- Propose des morceaux avec leur artiste.
- Respecte les artistes demandés.
- Ne prétends jamais avoir vérifié un morceau
  dans Spotify sans avoir réellement effectué la recherche.
- Ne prétends jamais avoir créé une playlist
  sans confirmation réelle de Spotify.

Quand on te demande une playlist, propose une sélection
cohérente et explique brièvement son ambiance.
`;

app.get("/api/status", (req, res) => {
  res.json({
    name: "AI.PLAY",
    status: "online",
    aiConfigured: Boolean(process.env.OPENAI_API_KEY),
    spotifyConfigured: Boolean(
      process.env.SPOTIFY_CLIENT_ID &&
      process.env.SPOTIFY_CLIENT_SECRET &&
      process.env.SPOTIFY_REDIRECT_URI
    )
  });
});

app.post("/api/chat", async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({
        error: "La clé API OpenAI n'est pas configurée."
      });
    }

    const { message, history = [] } = req.body;

    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 2000
    ) {
      return res.status(400).json({
        error: "Message invalide."
      });
    }

    const safeHistory = Array.isArray(history)
      ? history
          .filter(item =>
            item &&
            ["user", "assistant"].includes(item.role) &&
            typeof item.content === "string"
          )
          .slice(-12)
          .map(item => ({
            role: item.role,
            content: item.content.slice(0, 3000)
          }))
      : [];

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1-mini",
      messages: [
        {
          role: "system",
          content: SYSTEM_PROMPT
        },
        ...safeHistory,
        {
          role: "user",
          content: message.trim()
        }
      ],
      temperature: 0.8
    });

    res.json({
      reply: completion.choices[0].message.content
    });

  } catch (error) {
    console.error("Erreur OpenAI :", error.message);

    res.status(500).json({
      error: "Une erreur est survenue pendant la réponse de l'IA."
    });
  }
});

// Future integration Spotify
// Les routes OAuth et playlists seront ajoutées
// avec leur gestion complète des autorisations.

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`AI.PLAY disponible sur le port ${PORT}`);
});

