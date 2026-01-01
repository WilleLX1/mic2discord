const { Client, GatewayIntentBits } = require("discord.js");
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  VoiceConnectionStatus,
  entersState,
  AudioPlayerStatus,
} = require("@discordjs/voice");
const { spawn } = require("child_process");

const TOKEN = process.env.DISCORD_TOKEN;

// Selected mic device (DirectShow display name)
let selectedMic = "Microphone (3- USB Audio CODEC )"; // default fallback
let cachedMics = []; // populated by !mics

let connection = null;
let player = null;
let ffmpeg = null;

function spawnFfmpegMic(deviceName) {
  // Low-latency capture from DirectShow microphone -> raw PCM -> pipe
  const args = [
    "-hide_banner",
    "-loglevel",
    "warning",

    // Reduce startup analysis/buffering latency
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-flush_packets",
    "1",
    "-probesize",
    "32",
    "-analyzeduration",
    "0",

    // DirectShow input buffering (smaller -> lower latency, too small -> glitches)
    "-rtbufsize",
    "16M",

    "-f",
    "dshow",
    "-i",
    `audio=${deviceName}`,

    // Force Discord-friendly PCM format (voice lib will encode to Opus)
    "-ac",
    "2",
    "-ar",
    "48000",
    "-f",
    "s16le",
    "pipe:1",
  ];

  const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });

  // FFmpeg writes device/open errors to stderr; keep it for debugging.
  p.stderr.on("data", (d) => {
    const s = d.toString();
    // Uncomment to see all ffmpeg logs
    // console.log("[ffmpeg]", s.trim());
    if (/Error|error|Could not|cannot|Device|dshow/i.test(s)) {
      console.log("[ffmpeg]", s.trim());
    }
  });

  p.on("error", (err) => console.error("ffmpeg spawn error:", err));
  p.on("close", (code, signal) => {
    console.log(`ffmpeg exited. code=${code} signal=${signal}`);
  });

  return p;
}

function stopStreaming() {
  try {
    if (player) {
      player.stop(true);
      player = null;
    }
    if (connection) {
      connection.destroy();
      connection = null;
    }
    if (ffmpeg) {
      // Graceful stop, then force
      ffmpeg.kill("SIGTERM");
      setTimeout(() => {
        if (ffmpeg && !ffmpeg.killed) ffmpeg.kill("SIGKILL");
      }, 500);
      ffmpeg = null;
    }
  } catch (e) {
    console.error("Stop error:", e);
  }
}

async function startStreaming(voiceChannel, deviceName) {
  connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: voiceChannel.guild.id,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

  ffmpeg = spawnFfmpegMic(deviceName);

  player = createAudioPlayer();
  const resource = createAudioResource(ffmpeg.stdout, {
    inputType: StreamType.Raw,
  });

  player.play(resource);
  connection.subscribe(player);

  player.on("error", (e) => console.error("Audio player error:", e));
  player.on(AudioPlayerStatus.Playing, () =>
    console.log(`Mic streaming started. device="${deviceName}"`)
  );
}

function isStreaming() {
  return !!(connection && player && ffmpeg && !ffmpeg.killed);
}

function restartStreamingWithSelectedMic() {
  if (!connection) return false;

  // Stop only the audio pipeline; keep the voice connection
  try {
    if (player) {
      player.stop(true);
      player = null;
    }
    if (ffmpeg) {
      ffmpeg.kill("SIGTERM");
      setTimeout(() => {
        if (ffmpeg && !ffmpeg.killed) ffmpeg.kill("SIGKILL");
      }, 300);
      ffmpeg = null;
    }
  } catch (e) {
    console.error("Restart pipeline stop error:", e);
  }

  // Start new pipeline on same connection
  try {
    ffmpeg = spawnFfmpegMic(selectedMic);

    player = createAudioPlayer();
    const resource = createAudioResource(ffmpeg.stdout, {
      inputType: StreamType.Raw,
    });

    player.play(resource);
    connection.subscribe(player);

    player.on("error", (e) => console.error("Audio player error:", e));
    player.on(AudioPlayerStatus.Playing, () =>
      console.log(`Mic streaming (switched). device="${selectedMic}"`)
    );

    return true;
  } catch (e) {
    console.error("Restart pipeline start error:", e);
    return false;
  }
}

// Lists DirectShow audio devices by parsing ffmpeg -list_devices output.
function listDshowAudioDevices() {
  return new Promise((resolve, reject) => {
    const args = ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"];
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });

    let stderr = "";
    p.stderr.on("data", (d) => (stderr += d.toString()));

    p.on("error", reject);
    p.on("close", () => {
      // Parse lines like:
      // [dshow @ ...] "Microphone (3- USB Audio CODEC )" (audio)
      const lines = stderr.split(/\r?\n/);
      const mics = [];
      for (const line of lines) {
        const m = line.match(/"(.+)"\s+\(audio\)/);
        if (m && m[1]) mics.push(m[1]);
      }
      resolve(mics);
    });
  });
}

function chunkLines(lines, maxChars = 1800) {
  const chunks = [];
  let cur = "";
  for (const line of lines) {
    if ((cur + line + "\n").length > maxChars) {
      chunks.push(cur);
      cur = "";
    }
    cur += line + "\n";
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.on("messageCreate", async (msg) => {
  if (msg.author.bot) return;

  const content = msg.content.trim();

  if (content === "!mics") {
    try {
      cachedMics = await listDshowAudioDevices();
      if (!cachedMics.length) return msg.reply("No DirectShow audio devices found.");

      const lines = cachedMics.map((name, i) => `${i}: ${name}`);
      const chunks = chunkLines(lines);

      await msg.reply(
        `Found ${cachedMics.length} mic device(s). Use \`!mic <index>\` to select.\nCurrent: "${selectedMic}"`
      );

      for (const c of chunks) {
        await msg.channel.send("```txt\n" + c + "```");
      }
    } catch (e) {
      console.error(e);
      return msg.reply("Failed to list mics. Ensure ffmpeg is in PATH.");
    }
    return;
  }

  if (content.startsWith("!mic ")) {
    const parts = content.split(/\s+/);
    const idx = Number(parts[1]);
    if (!Number.isInteger(idx)) return msg.reply("Usage: `!mic <index>` (run `!mics` first).");

    if (!cachedMics.length) {
      // Auto-populate if not cached yet
      cachedMics = await listDshowAudioDevices();
    }
    if (idx < 0 || idx >= cachedMics.length)
      return msg.reply(`Invalid index. Run \`!mics\` to see valid indices (0..${cachedMics.length - 1}).`);

    selectedMic = cachedMics[idx];

    if (isStreaming()) {
        const ok = restartStreamingWithSelectedMic();
        if (ok) return msg.reply(`Switched microphone live to: "${selectedMic}"`);
        return msg.reply(`Selected microphone: "${selectedMic}" (switch failed; run !micstop then !micstart)`);
    }

    return msg.reply(`Selected microphone: "${selectedMic}"`);
  }

  if (content === "!micstart") {
    const vc = msg.member?.voice?.channel;
    if (!vc) return msg.reply("Join a voice channel first.");

    stopStreaming();

    try {
      await startStreaming(vc, selectedMic);
      return msg.reply(`Streaming microphone: "${selectedMic}"`);
    } catch (e) {
      console.error(e);
      stopStreaming();
      return msg.reply(
        "Failed to start mic stream. Check mic permissions (Windows Privacy), device name, and that no app has exclusive access."
      );
    }
  }

  if (content === "!micstop") {
    stopStreaming();
    return msg.reply("Stopped mic stream.");
  }

  if (content === "!micstatus") {
    const running = !!(connection && player && ffmpeg && !ffmpeg.killed);
    return msg.reply(
      running ? `Mic stream is running: "${selectedMic}"` : `Mic stream is stopped. Selected: "${selectedMic}"`
    );
  }
});

client.once("clientReady", () => console.log(`Logged in as ${client.user.tag}`));
client.login(TOKEN);
