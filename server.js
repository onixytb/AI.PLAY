
require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = "openai/gpt-oss-120b";

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const SPOTIFY_REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI;
const SESSION_SECRET = process.env.SESSION_SECRET;

const sessions = new Map();
const pendingStates = new Map();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));


const SYSTEM_PROMPT = `
Tu es AI.PLAY, un assistant musical intelligent spécialisé
dans la musique et la création de playlists Spotify.

IMPORTANT :
- Tu connais les artistes français et internationaux.
- Werenoi est un rappeur français.
- N'affirme jamais qu'un artiste est inconnu sans raison.
- Un nom propre peut être un artiste, même s'il ne correspond pas à un genre.
- Comprends les demandes comme "Fais-moi une playlist Werenoi".
- Recherche les artistes et chansons avec leur nom exact.
- Ne demande pas de précision si la demande est déjà claire.

Réponds uniquement avec un JSON valide :

{
  "reply": "Ton message",
  "playlist": {
    "name": "Nom de la playlist",
    "description": "Description",
    "tracks": [
      {
        "artist": "Artiste",
        "title": "Chanson"
      }
    ]
  }
}

Si aucune playlist n'est demandée :

{
  "reply": "Ta réponse",
  "playlist": null
}

Pour une playlist :
- Propose 15 à 20 chansons.
- Utilise des titres réellement existants.
- Respecte l'artiste demandé.
- Ne mélange pas plusieurs artistes sans demande.
- N'invente jamais de chansons.
- Le JSON doit être valide, sans texte supplémentaire.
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

      const a = Buffer.from(signature);
      const b = Buffer.from(expected);

      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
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
  const id = getSessionId(req, res);

  if (!sessions.has(id)) {
    sessions.set(id, {
      spotifyAccessToken: null,
      spotifyRefreshToken: null,
      spotifyExpiresAt: 0,
      user: null
    });
  }

  return sessions.get(id);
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

  const response = await fetch(
    "https://accounts.spotify.com/api/token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.spotifyRefreshToken
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error_description || "Erreur Spotify.");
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
      data.error?.message || "Erreur Spotify."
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

    const found = search.tracks?.items?.[0];

    if (found) {
      trackUris.push(found.uri);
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

// État du serveur
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    app: "AI.PLAY",
    provider: "Groq"
  });
});

// Connexion Spotify
app.get("/auth/spotify", (req, res) => {
  if (!spotifyConfigured()) {
    return res.status(500).send("Configuration Spotify incomplète.");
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

// Retour Spotify
app.get("/auth/spotify/callback", async (req, res) => {
  try {
    const { code, state, error } = req.query;

    if (error) {
      return res.status(400).send("Connexion Spotify annulée.");
    }

    const pending = pendingStates.get(state);

    if (!pending) {
      return res.status(400).send("État Spotify invalide.");
    }

    pendingStates.delete(state);

    if (Date.now() - pending.createdAt > 600000) {
      return res.status(400).send("Connexion expirée.");
    }

    const credentials = Buffer.from(
      `${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`
    ).toString("base64");

    const response = await fetch(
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

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error_description || "Erreur Spotify.");
    }

    const session = sessions.get(pending.sessionId);

    if (!session) {
      throw new Error("Session introuvable.");
    }

    session.spotifyAccessToken = data.access_token;
    session.spotifyRefreshToken = data.refresh_token;
    session.spotifyExpiresAt = Date.now() + data.expires_in * 1000;

    const user = await spotifyRequest(session, "/me");

    session.user = {
      id: user.id,
      display_name: user.display_name,
      images: user.images
    };

    res.redirect("/?spotify=connected");
  } catch (error) {
    console.error("Spotify callback:", error.message);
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

  res.json({ success: true });
});

// Chat AI avec Groq
app.post("/api/chat", async (req, res) => {
  try {
    if (!GROQ_API_KEY) {
      return res.status(500).json({
        error: "GROQ_API_KEY n'est pas configurée dans Render."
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

    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: GROQ_MODEL,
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
          response_format: {
            type: "json_object"
          },
          temperature: 0.7,
          max_completion_tokens: 3000
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Erreur Groq:", data);

      return res.status(500).json({
        error: data.error?.message || "Erreur Groq."
      });
    }

    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error("Réponse vide de Groq.");
    }

    const aiResult = JSON.parse(content);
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
            "\n\nConnecte ton compte Spotify pour la créer.",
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
        console.error("Création playlist:", error.message);

        return res.json({
          reply:
            (aiResult.reply || "Playlist préparée.") +
            "\n\nErreur Spotify : " + error.message,
          playlist: aiResult.playlist,
          spotifyConnected: true,
          playlistCreated: false
        });
      }
    }

    res.json({
      reply: aiResult.reply || "Voilà !",
      playlist: aiResult.playlist || null,
      playlistResult,
      playlistCreated: Boolean(playlistResult),
      spotifyConnected: Boolean(
        getSession(req, res).spotifyRefreshToken
      )
    });

  } catch (error) {
    console.error("Erreur chat:", error);

    res.status(500).json({
      error: error.message || "Erreur interne."
    });
  }
});

// Page introuvable
app.use((req, res) => {
  res.status(404).send("Page introuvable.");
});

// Erreurs serveur
app.use((err, req, res, next) => {
  console.error("Erreur serveur:", err);

  res.status(500).json({
    error: "Erreur interne du serveur."
  });
});

// Nettoyage des connexions expirées
setInterval(() => {
  const now = Date.now();

  for (const [state, data] of pendingStates.entries()) {
    if (now - data.createdAt > 600000) {
      pendingStates.delete(state);
    }
  }
}, 60000);

// Démarrage
app.listen(PORT, () => {
  console.log(`AI.PLAY lancé sur le port ${PORT}`);
});
