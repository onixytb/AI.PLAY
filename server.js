
require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const SPOTIFY_REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI;

const SESSION_SECRET = process.env.SESSION_SECRET;

const sessions = new Map();
const pendingStates = new Map();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const SYSTEM_PROMPT = `
Tu es AI.PLAY, un assistant musical intégré à Spotify.

Ton rôle est de comprendre les demandes musicales des utilisateurs
et de créer des playlists adaptées à leurs goûts.

Tu dois répondre uniquement avec un JSON valide de cette forme :

{
  "reply": "Ton message destiné à l'utilisateur",
  "playlist": {
    "name": "Nom de la playlist",
    "description": "Description de la playlist",
    "tracks": [
      {
        "artist": "Nom de l'artiste",
        "title": "Nom de la chanson"
      }
    ]
  }
}

Si l'utilisateur ne demande pas de playlist, utilise :

{
  "reply": "Ta réponse",
  "playlist": null
}

Règles :
- Réponds en français.
- Comprends les artistes, les genres et les ambiances musicales.
- Pour une playlist, propose environ 15 à 25 chansons.
- Ne crée pas de playlist si l'utilisateur ne le demande pas.
- Ne prétends jamais qu'une playlist a été créée si ce n'est pas le cas.
- N'invente pas de titres de chansons.
- Le JSON doit être valide, sans texte autour.
`;

function getSessionId(req, res) {
  const cookies = req.headers.cookie || "";
  const match = cookies.match(/aiplay_session=([^;]+)/);

  if (match) {
    const parts = match[1].split(".");
    const sessionId = parts[0];
    const signature = parts[1];

    if (sessionId && signature && SESSION_SECRET) {
      const expected = crypto
        .createHmac("sha256", SESSION_SECRET)
        .update(sessionId)
        .digest("hex");

      const sigBuffer = Buffer.from(signature);
      const expectedBuffer = Buffer.from(expected);

      if (
        sigBuffer.length === expectedBuffer.length &&
        crypto.timingSafeEqual(sigBuffer, expectedBuffer)
      ) {
        return sessionId;
      }
    }
  }

  const sessionId = crypto.randomBytes(24).toString("hex");

  const signature = crypto
    .createHmac("sha256", SESSION_SECRET || "temporary-secret")
    .update(sessionId)
    .digest("hex");

  res.setHeader(
    "Set-Cookie",
    `aiplay_session=${sessionId}.${signature}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`
  );

  return sessionId;
}

function getSession(req, res) {
  const sessionId = getSessionId(req, res);

  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      spotifyAccessToken: null,
      spotifyRefreshToken: null,
      spotifyExpiresAt: 0,
      user: null
    });
  }

  return sessions.get(sessionId);
}

function spotifyConfigured() {
  return Boolean(
    SPOTIFY_CLIENT_ID &&
    SPOTIFY_CLIENT_SECRET &&
    SPOTIFY_REDIRECT_URI
  );
}

async function getSpotifyToken(session) {
  if (
    session.spotifyAccessToken &&
    Date.now() < session.spotifyExpiresAt - 60000
  ) {
    return session.spotifyAccessToken;
  }

  if (!session.spotifyRefreshToken) {
    throw new Error("Spotify n'est pas connecté.");
  }

  const credentials = Buffer.from(
    `${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`
  ).toString("base64");

  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: session.spotifyRefreshToken
    })
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error_description || "Impossible de renouveler le token Spotify.");
  }

  session.spotifyAccessToken = data.access_token;
  session.spotifyExpiresAt = Date.now() + data.expires_in * 1000;

  if (data.refresh_token) {
    session.spotifyRefreshToken = data.refresh_token;
  }

  return session.spotifyAccessToken;
}

async function spotifyRequest(session, endpoint, options = {}) {
  const token = await getSpotifyToken(session);

  const response = await fetch(
    `https://api.spotify.com/v1${endpoint}`,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    }
  );

  const text = await response.text();
  let data = {};

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }

  if (!response.ok) {
    throw new Error(
      data.error?.message || "Erreur lors de la communication avec Spotify."
    );
  }

  return data;
}

async function createSpotifyPlaylist(session, playlistData) {
  const playlist = await spotifyRequest(
    session,
    "/me/playlists",
    {
      method: "POST",
      body: JSON.stringify({
        name: playlistData.name || "Ma playlist AI.PLAY",
        description: playlistData.description || "Créée avec AI.PLAY",
        public: false
      })
    }
  );

  const trackUris = [];

  for (const track of playlistData.tracks || []) {
    if (!track.title || !track.artist) continue;

    const query = encodeURIComponent(
      `track:${track.title} artist:${track.artist}`
    );

    const search = await spotifyRequest(
      session,
      `/search?q=${query}&type=track&limit=1`
    );

    const foundTrack = search.tracks?.items?.[0];

    if (foundTrack) {
      trackUris.push(foundTrack.uri);
    }
  }

  if (trackUris.length > 0) {
    await spotifyRequest(
      session,
      `/playlists/${playlist.id}/items`,
      {
        method: "POST",
        body: JSON.stringify({
          uris: trackUris
        })
      }
    );
  }

  return {
    id: playlist.id,
    name: playlist.name,
    url: playlist.external_urls?.spotify,
    tracksAdded: trackUris.length
  };
}

// Vérification du serveur
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    app: "AI.PLAY"
  });
});

// Connexion Spotify
app.get("/auth/spotify", (req, res) => {
  if (!spotifyConfigured()) {
    return res.status(500).send("La configuration Spotify est incomplète.");
  }

  const sessionId = getSessionId(req, res);
  const state = crypto.randomBytes(20).toString("hex");

  pendingStates.set(state, {
    sessionId,
    createdAt: Date.now()
  });

  const scopes = [
    "user-read-private",
    "playlist-modify-private",
    "playlist-modify-public"
  ].join(" ");

  const params = new URLSearchParams({
    response_type: "code",
    client_id: SPOTIFY_CLIENT_ID,
    scope: scopes,
    redirect_uri: SPOTIFY_REDIRECT_URI,
    state
  });

  res.redirect(
    `https://accounts.spotify.com/authorize?${params.toString()}`
  );
});

// Retour après connexion Spotify
app.get("/auth/spotify/callback", async (req, res) => {
  try {
    const { code, state, error } = req.query;

    if (error) {
      return res.status(400).send("Connexion Spotify annulée.");
    }

    const pending = pendingStates.get(state);

    if (!pending) {
      return res.status(400).send("État de connexion invalide ou expiré.");
    }

    pendingStates.delete(state);

    if (Date.now() - pending.createdAt > 10 * 60 * 1000) {
      return res.status(400).send("La connexion a expiré. Réessaie.");
    }

    const credentials = Buffer.from(
      `${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`
    ).toString("base64");

    const tokenResponse = await fetch(
      "https://accounts.spotify.com/api/token",
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: SPOTIFY_REDIRECT_URI
        })
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok) {
      throw new Error(
        tokenData.error_description || "Connexion Spotify impossible."
      );
    }

    const session = sessions.get(pending.sessionId);

    if (!session) {
      throw new Error("Session introuvable. Réessaie de te connecter.");
    }

    session.spotifyAccessToken = tokenData.access_token;
    session.spotifyRefreshToken = tokenData.refresh_token;
    session.spotifyExpiresAt = Date.now() + tokenData.expires_in * 1000;

    const user = await spotifyRequest(
      session,
      "/me"
    );

    session.user = {
      id: user.id,
      display_name: user.display_name,
      images: user.images
    };

    res.redirect("/?spotify=connected");
  } catch (error) {
    console.error("Erreur Spotify callback :", error.message);
    res.redirect("/?spotify=error");
  }
});

// Statut Spotify
app.get("/api/spotify/status", (req, res) => {
  const session = getSession(req, res);

  res.json({
    connected: Boolean(session.spotifyRefreshToken),
    user: session.user
  });
});

// Déconnexion Spotify
app.post("/api/spotify/logout", (req, res) => {
  const session = getSession(req, res);

  session.spotifyAccessToken = null;
  session.spotifyRefreshToken = null;
  session.spotifyExpiresAt = 0;
  session.user = null;

  res.json({
    success: true
  });
});

// Chat AI.PLAY
app.post("/api/chat", async (req, res) => {
  try {
    if (!OPENAI_API_KEY) {
      return res.status(500).json({
        error: "La clé API OpenAI n'est pas configurée sur le serveur."
      });
    }

    const { message, history = [] } = req.body;

    if (!message || typeof message !== "string") {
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
          .slice(-20)
          .map(item => ({
            role: item.role,
            content: item.content.slice(0, 4000)
          }))
      : [];

    const openaiResponse = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [
            {
              role: "system",
              content: SYSTEM_PROMPT
            },
            ...safeHistory,
            {
              role: "user",
              content: message.slice(0, 4000)
            }
          ],
          temperature: 0.7,
          response_format: {
            type: "json_object"
          }
        })
      }
    );

    const openaiData = await openaiResponse.json();

    if (!openaiResponse.ok) {
      console.error("Erreur OpenAI :", openaiData);
      return res.status(500).json({
        error: openaiData.error?.message || "Erreur avec OpenAI."
      });
    }

    const content = openaiData.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error("Réponse vide de l'intelligence artificielle.");
    }

    let aiResult;

    try {
      aiResult = JSON.parse(content);
    } catch {
      throw new Error("La réponse de l'IA n'est pas au bon format.");
    }

    let playlistResult = null;

    if (
      aiResult.playlist &&
      Array.isArray(aiResult.playlist.tracks) &&
      aiResult.playlist.tracks.length > 0
    ) {
      const session = getSession(req, res);

      if (!session.spotifyRefreshToken) {
        return res.json({
          reply:
            (aiResult.reply || "Voici ta playlist !") +
            "\n\nConnecte d'abord ton compte Spotify pour créer cette playlist.",
          playlist: aiResult.playlist,
          spotifyConnected: false
        });
      }

      try {
        playlistResult = await createSpotifyPlaylist(
          session,
          aiResult.playlist
        );
      } catch (error) {
        console.error("Erreur création playlist :", error.message);

        return res.json({
          reply:
            (aiResult.reply || "J'ai préparé ta playlist.") +
            "\n\nJe n'ai pas réussi à la créer sur Spotify : " +
            error.message,
          playlist: aiResult.playlist,
          spotifyConnected: true,
          playlistCreated: false
        });
      }
    }

    res.json({
      reply: aiResult.reply || "Voilà ce que j'ai trouvé pour toi !",
      playlist: aiResult.playlist || null,
      playlistResult,
      playlistCreated: Boolean(playlistResult),
      spotifyConnected: Boolean(
        getSession(req, res).spotifyRefreshToken
      )
    });
  } catch (error) {
    console.error("Erreur chat :", error);

    res.status(500).json({
      error: error.message || "Une erreur est survenue."
    });
  }
});

// Page introuvable
app.use((req, res) => {
  res.status(404).send("Page introuvable.");
});

// Gestion des erreurs
app.use((err, req, res, next) => {
  console.error("Erreur serveur :", err);

  res.status(500).json({
    error: "Une erreur interne est survenue."
  });
});

// Nettoyage des états de connexion expirés
setInterval(() => {
  const now = Date.now();

  for (const [state, data] of pendingStates.entries()) {
    if (now - data.createdAt > 10 * 60 * 1000) {
      pendingStates.delete(state);
    }
  }
}, 60 * 1000);

// Démarrage
app.listen(PORT, () => {
  console.log(`AI.PLAY lancé sur le port ${PORT}`);
});
