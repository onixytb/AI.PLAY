
const chatArea = document.getElementById("chatArea");
const messagesElement = document.getElementById("messages");
const welcome = document.getElementById("welcome");
const input = document.getElementById("messageInput");
const sendButton = document.getElementById("sendButton");
const newChatButton = document.getElementById("newChat");
const historyList = document.getElementById("historyList");
const menuButton = document.getElementById("menuButton");
const sidebar = document.getElementById("sidebar");

const STORAGE_KEY = "ai_play_conversations";

let conversations = loadConversations();
let currentConversation = createConversation();
let loading = false;

function loadConversations() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveConversations() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(conversations.slice(0, 40))
    );
  } catch (error) {
    console.error("Impossible de sauvegarder :", error);
  }
}

function createConversation() {
  return {
    id: crypto.randomUUID(),
    title: "Nouvelle conversation",
    messages: [],
    date: Date.now()
  };
}

function escapeHTML(text) {
  return String(text).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  })[char]);
}

function formatMessage(text) {
  let safe = escapeHTML(text);

  safe = safe.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\*(.*?)\*/g, "<em>$1</em>");
  safe = safe.replace(/^### (.+)$/gm, "<strong>$1</strong>");
  safe = safe.replace(/^## (.+)$/gm, "<strong>$1</strong>");
  safe = safe.replace(/^# (.+)$/gm, "<strong>$1</strong>");
  safe = safe.replace(/^- (.+)$/gm, "• $1");
  safe = safe.replace(/\n/g, "<br>");

  return safe;
}

function renderMessage(message) {
  const wrapper = document.createElement("div");
  wrapper.className = `message ${message.role}`;

  const content = document.createElement("div");
  content.className = "message-content";
  content.innerHTML = formatMessage(message.content);

  if (message.role === "assistant") {
    const avatar = document.createElement("div");
    avatar.className = "message-avatar";
    avatar.textContent = "♫";
    wrapper.appendChild(avatar);
  }

  wrapper.appendChild(content);
  messagesElement.appendChild(wrapper);
}

function showConversation() {
  messagesElement.innerHTML = "";

  const hasMessages = currentConversation.messages.length > 0;
  welcome.classList.toggle("hidden", hasMessages);

  currentConversation.messages.forEach(renderMessage);

  chatArea.scrollTop = chatArea.scrollHeight;
  renderHistory();
}

function renderHistory() {
  historyList.innerHTML = "";

  if (!conversations.length) {
    const empty = document.createElement("p");
    empty.className = "empty-history";
    empty.textContent = "Tes conversations apparaîtront ici.";
    historyList.appendChild(empty);
    return;
  }

  conversations.forEach(conversation => {
    const button = document.createElement("button");

    button.className = "history-item";
    button.textContent = conversation.title;
    button.title = conversation.title;

    if (conversation.id === currentConversation.id) {
      button.classList.add("selected");
    }

    button.addEventListener("click", () => {
      if (loading) return;

      currentConversation = conversation;
      showConversation();
      sidebar.classList.remove("open");
    });

    historyList.appendChild(button);
  });
}

function updateConversation() {
  const index = conversations.findIndex(
    item => item.id === currentConversation.id
  );

  if (index !== -1) {
    conversations[index] = currentConversation;
  } else {
    conversations.unshift(currentConversation);
  }

  conversations.sort((a, b) => b.date - a.date);
  conversations = conversations.slice(0, 40);

  saveConversations();
  renderHistory();
}

function addMessage(role, content) {
  const message = { role, content };

  currentConversation.messages.push(message);
  renderMessage(message);

  chatArea.scrollTop = chatArea.scrollHeight;

  return message;
}

function showTyping() {
  const typing = document.createElement("div");

  typing.className = "message assistant";
  typing.id = "typingIndicator";

  const avatar = document.createElement("div");
  avatar.className = "message-avatar";
  avatar.textContent = "♫";

  const text = document.createElement("div");
  text.className = "typing";
  text.textContent = "AI.PLAY réfléchit...";

  typing.appendChild(avatar);
  typing.appendChild(text);
  messagesElement.appendChild(typing);

  chatArea.scrollTop = chatArea.scrollHeight;
}

function removeTyping() {
  document.getElementById("typingIndicator")?.remove();
}

function autoResize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 140) + "px";
}

async function sendMessage(text) {
  if (loading) return;

  const message = String(text || "").trim();

  if (!message || message.length > 2000) return;

  const previousMessages = [...currentConversation.messages];

  welcome.classList.add("hidden");
  addMessage("user", message);

  if (currentConversation.messages.length === 1) {
    currentConversation.title =
      message.length > 35
        ? message.substring(0, 35) + "..."
        : message;
  }

  currentConversation.date = Date.now();

  input.value = "";
  input.style.height = "auto";

  loading = true;
  sendButton.disabled = true;

  showTyping();

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        message,
        history: previousMessages
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Erreur du serveur.");
    }

    if (!data.reply || typeof data.reply !== "string") {
      throw new Error("L'IA n'a pas renvoyé de réponse.");
    }

    removeTyping();

    addMessage("assistant", data.reply);

    if (data.playlistCreated && data.playlistResult) {
      const result = data.playlistResult;

      let playlistMessage =
        "🎵 **Playlist créée sur Spotify !**\n\n" +
        "**" + result.name + "**\n" +
        result.tracksAdded + " chansons ajoutées.";

      if (result.url) {
        playlistMessage += "\n\n👉 [Ouvrir ma playlist Spotify](" +
          result.url + ")";
      }

      addMessage("assistant", playlistMessage);

    } else if (data.playlist && !data.playlistCreated) {
      if (data.spotifyConnected) {
        addMessage(
          "assistant",
          "La playlist a été préparée, mais Spotify n'a pas confirmé sa création. Consulte le message d'erreur ci-dessus."
        );
      } else {
        addMessage(
          "assistant",
          "Connecte ton compte Spotify pour créer cette playlist automatiquement."
        );
      }
    }

    updateConversation();

  } catch (error) {
    removeTyping();

    addMessage(
      "assistant",
      "Je n'arrive pas à répondre pour le moment.\n\n" +
      error.message +
      "\n\nVérifie que le serveur est lancé et que ta clé API est configurée."
    );

  } finally {
    loading = false;
    sendButton.disabled = false;
    input.focus();
    chatArea.scrollTop = chatArea.scrollHeight;
  }
}

sendButton.addEventListener("click", () => {
  sendMessage(input.value);
});

input.addEventListener("input", autoResize);

input.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendMessage(input.value);
  }
});

document.querySelectorAll(".suggestion").forEach(button => {
  button.addEventListener("click", () => {
    sendMessage(button.dataset.prompt);
  });
});

newChatButton.addEventListener("click", () => {
  if (loading) return;

  currentConversation = createConversation();

  messagesElement.innerHTML = "";
  welcome.classList.remove("hidden");

  renderHistory();
  sidebar.classList.remove("open");
});

document.getElementById("homeButton").addEventListener("click", () => {
  if (loading) return;

  currentConversation = createConversation();
  showConversation();

  sidebar.classList.remove("open");
});

document.getElementById("historyButton").addEventListener("click", () => {
  sidebar.classList.toggle("open");
});

menuButton.addEventListener("click", () => {
  sidebar.classList.toggle("open");
});

document.addEventListener("click", event => {
  if (
    window.innerWidth <= 700 &&
    sidebar.classList.contains("open") &&
    !sidebar.contains(event.target) &&
    !menuButton.contains(event.target)
  ) {
    sidebar.classList.remove("open");
  }
});

renderHistory();
showConversation();

console.log("AI.PLAY est prêt.");
