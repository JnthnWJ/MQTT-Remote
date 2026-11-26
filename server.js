const express = require('express');
const mqtt = require('mqtt');
const path = require('path');
const axios = require('axios');
const https = require('https');
// Keep-Alive agent to reduce TLS/connection overhead across many calls
const axiosSwitchBot = axios.create({
    httpsAgent: new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 20 })
});

require('dotenv').config();
const crypto = require('crypto');
const { NodeSSH } = require('node-ssh');

// Create Express app
const app = express();
const port = 3000;

// SwitchBot API credentials
const switchbotToken = process.env.SWITCHBOT_TOKEN;
const switchbotSecret = process.env.SWITCHBOT_SECRET;

// SSH Configuration for remote reboot
const sshConfig = {
    host: process.env.SSH_HOST || '192.168.0.100', // Default IP, override in .env
    username: process.env.SSH_USERNAME || 'pi',
    password: process.env.SSH_PASSWORD, // Optional: use password auth
    privateKeyPath: process.env.SSH_PRIVATE_KEY_PATH, // Optional: use key auth
    port: process.env.SSH_PORT || 22
};

// MQTT Configuration
const mqttBroker = 'mqtt://192.168.0.193:1883'; // Replace with your MQTT broker address
const mqttClient = mqtt.connect(mqttBroker);
const topics = {
    next: 'local/wallpaper/next',
    previous: 'local/wallpaper/previous'
};

// Handle MQTT connection
mqttClient.on('connect', () => {
  console.log('Connected to MQTT broker');
});

mqttClient.on('error', (err) => {
    console.error('MQTT connection error:', err);
});


// Valid TV commands and device IDs
const validCommands = ["Onoff", "Settings", "Home", "Back", "Playpause", "Volup", "Voldown", "Mute", "Up", "Down", "Left", "Right", "Enter"];
const hubDeviceId = "E4FDCBAD8606"; // Hub device ID
const tvDeviceId = "02-202502250756-40638993"; // TV device ID from the API response

// Normalize incoming command strings to canonical SwitchBot custom commands
function normalizeCommand(input) {
    if (!input) return null;
    const s = String(input).trim();
    const key = s.toLowerCase().replace(/\s|[_-]/g, '');
    const map = {
        onoff: 'Onoff', power: 'Onoff',
        settings: 'Settings',
        home: 'Home',
        back: 'Back',
        playpause: 'Playpause', 'play/pause': 'Playpause', play: 'Playpause', pause: 'Playpause',
        volup: 'Volup', volumeup: 'Volup', 'vol+': 'Volup', 'volume+': 'Volup',
        voldown: 'Voldown', volumedown: 'Voldown', 'vol-': 'Voldown', 'volume-': 'Voldown',
        mute: 'Mute',
        up: 'Up',
        down: 'Down',
        left: 'Left',
        right: 'Right',
        enter: 'Enter', ok: 'Enter', select: 'Enter'
    };
    return map[key] || null;
}

// Helper to send a single SwitchBot command
async function sendSwitchBotCommand(command) {
    const canonical = normalizeCommand(command);
    if (!canonical || !validCommands.includes(canonical)) {
        const err = new Error(`Invalid command: ${command}`);
        err.status = 400;
        throw err;
    }
    const { sign, t, nonce } = generateSwitchbotSignature();
    const requestBody = {
        command: canonical,
        parameter: 'default',
        commandType: 'customize'
    };

    const response = await axiosSwitchBot({
        method: 'POST',
        url: `https://api.switch-bot.com/v1.1/devices/${tvDeviceId}/commands`,
        headers: {
            Authorization: switchbotToken,
            sign,
            nonce,
            t: t.toString(),
            'Content-Type': 'application/json'
        },
        data: requestBody
    });
    return response;
}

// Function to generate SwitchBot API signature
function generateSwitchbotSignature() {
    const t = Date.now();
    const nonce = "requestID"; // Could be improved with a random UUID
    const data = switchbotToken + t + nonce;
    const sign = crypto
        .createHmac('sha256', switchbotSecret)
        .update(data)
        .digest('base64');
    return { sign, t, nonce };
}

// Middleware to parse JSON requests
app.use(express.json());

// Serve static files from the public directory
app.use(express.static(path.join(__dirname, 'public')));

// API endpoints
app.get('/api/wallpaper/next', (req, res) => {
  mqttClient.publish(topics.next, '');
  console.log('Published to topic:', topics.next);
  res.json({ success: true, action: 'next' });
});

app.get('/api/wallpaper/previous', (req, res) => {
  mqttClient.publish(topics.previous, '');
  console.log('Published to topic:', topics.previous);
    res.json({ success: true, action: 'previous' });
});

// Batch multiple TV commands with optional concurrency (must be before /api/tv/:command)
app.post('/api/tv/batch', async (req, res) => {
    try {
        const { command, count, mode = 'parallel', concurrency = 3 } = req.body || {};
        const canonical = normalizeCommand(command);
        if (!canonical || !validCommands.includes(canonical)) {
            return res.status(400).json({ success: false, message: `Invalid command: ${command}` });
        }
        const total = Math.min(Math.max(parseInt(count, 10) || 1, 1), 50); // clamp 1..50
        const limit = Math.max(1, Math.min(parseInt(concurrency, 10) || 3, 10));

        const failures = [];
        let successes = 0;

        const runOne = async (index) => {
            const maxRetries = 3;
            const baseDelay = 300; // ms
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    await sendSwitchBotCommand(canonical);
                    successes++;
                    return;
                } catch (e) {
                    const status = e.response?.status;
                    const retriable = status === 429 || status === 423 || status >= 500;
                    if (!retriable || attempt === maxRetries) {
                        failures.push({ index, attempt, status, error: e.response?.data || e.message });
                        return;
                    }
                    // backoff with jitter
                    const delay = baseDelay * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
                    // eslint-disable-next-line no-await-in-loop
                    await new Promise(r => setTimeout(r, delay));
                }
            }
        };

        if (mode === 'sequential' || limit === 1) {
            for (let i = 0; i < total; i++) {
                // eslint-disable-next-line no-await-in-loop
                await runOne(i);
            }
        } else {
            let nextIndex = 0;
            const worker = async () => {
                while (true) {
                    const i = nextIndex++;
                    if (i >= total) break;
                    // eslint-disable-next-line no-await-in-loop
                    await runOne(i);
                }
            };
            await Promise.all(Array.from({ length: Math.min(limit, total) }, () => worker()))
        }

        res.json({
            success: failures.length === 0,
            command: canonical,
            requested: total,
            successes,
            failures: failures.slice(0, 10),
            mode: mode === 'sequential' ? 'sequential' : 'parallel',
            concurrency: limit
        });
    } catch (err) {
        console.error('Batch endpoint error:', err);
        res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
    }
});

// SwitchBot API endpoints
app.post('/api/tv/:command', async (req, res) => {
    const { command } = req.params;
    try {
        const response = await sendSwitchBotCommand(command);
        console.log("Response:", response.status, response.data);
        res.json({ success: true, message: `TV command '${command}' sent successfully`, data: response.data });
    } catch (error) {
        console.error("Error sending command to SwitchBot:", error);
        if (error.response) {
            res.status(error.response.status).json({
                success: false,
                message: `Failed to send command '${command}'`,
                data: error.response.data
            });
        } else {
            res.status(error.status || 500).json({
                success: false,
                message: error.message || 'Internal server error'
            });
        }
    }
});

// Batch multiple TV commands with optional concurrency
app.post('/api/tv/batch', async (req, res) => {
    try {
        const { command, count, mode = 'parallel', concurrency = 3 } = req.body || {};
        const canonical = normalizeCommand(command);
        if (!canonical || !validCommands.includes(canonical)) {
            return res.status(400).json({ success: false, message: `Invalid command: ${command}` });
        }
        const total = Math.min(Math.max(parseInt(count, 10) || 1, 1), 50); // clamp 1..50
        const limit = Math.max(1, Math.min(parseInt(concurrency, 10) || 3, 10));

        const failures = [];
        let successes = 0;

        const runOne = async (index) => {
            try {
                await sendSwitchBotCommand(command);
                successes++;
            } catch (e) {
                failures.push({ index, error: e.response?.data || e.message });
            }
        };

        if (mode === 'sequential' || limit === 1) {
            for (let i = 0; i < total; i++) {
                // eslint-disable-next-line no-await-in-loop
                await runOne(i);
            }
        } else {
            let nextIndex = 0;
            const worker = async () => {
                while (true) {
                    const i = nextIndex++;
                    if (i >= total) break;
                    // eslint-disable-next-line no-await-in-loop
                    await runOne(i);
                }
            };
            await Promise.all(Array.from({ length: Math.min(limit, total) }, () => worker()))
        }

        res.json({
            success: failures.length === 0,
            command,
            requested: total,
            successes,
            failures: failures.slice(0, 10),
            mode: mode === 'sequential' ? 'sequential' : 'parallel',
            concurrency: limit
        });
    } catch (err) {
        console.error('Batch endpoint error:', err);
        res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
    }
});

// SSH Reboot endpoint
app.post('/api/reboot', async (req, res) => {
    console.log('Reboot request received');

    // Validate SSH configuration
    if (!sshConfig.host || !sshConfig.username) {
        return res.status(400).json({
            success: false,
            message: 'SSH configuration incomplete. Please set SSH_HOST and SSH_USERNAME in environment variables.'
        });
    }

    if (!sshConfig.password) {
        return res.status(400).json({
            success: false,
            message: 'SSH password required for reboot functionality. Please set SSH_PASSWORD in environment variables.'
        });
    }

    const ssh = new NodeSSH();

    try {
        console.log(`Attempting SSH connection to ${sshConfig.username}@${sshConfig.host}:${sshConfig.port}`);

        // Prepare connection config with password authentication
        const connectionConfig = {
            host: sshConfig.host,
            username: sshConfig.username,
            port: sshConfig.port,
            password: sshConfig.password
        };

        console.log('Using password authentication for reboot');

        // Connect to the remote machine
        await ssh.connect(connectionConfig);
        console.log('SSH connection established');

        // Execute reboot command using sudo with password
        console.log('Executing reboot command with sudo...');

        // Use echo to pipe the password to sudo
        const sudoCommand = `echo '${sshConfig.password}' | sudo -S reboot`;

        const rebootResult = await ssh.execCommand(sudoCommand, {
            options: { pty: true }
        });

        console.log('Reboot command result:', {
            code: rebootResult.code,
            stdout: rebootResult.stdout,
            stderr: rebootResult.stderr
        });

        // Note: A successful reboot might return a non-zero code due to connection termination
        // Check if the error is related to connection loss rather than command failure
        if (rebootResult.code !== 0 &&
            !rebootResult.stderr.includes('connection') &&
            !rebootResult.stderr.includes('broken pipe') &&
            !rebootResult.stderr.includes('Connection to') &&
            rebootResult.stderr.trim() !== '') {

            console.log('Reboot command may have failed:', rebootResult.stderr);
            throw new Error(`Reboot command failed: ${rebootResult.stderr}`);
        }

        console.log('Reboot command executed successfully');

        // Close the SSH connection
        ssh.dispose();

        res.json({
            success: true,
            message: 'Reboot command sent successfully',
            host: sshConfig.host
        });

    } catch (error) {
        console.error('SSH reboot error:', error);

        // Clean up SSH connection
        ssh.dispose();

        // Determine error type and provide helpful message
        let errorMessage = 'Failed to execute reboot command';
        if (error.message.includes('connect')) {
            errorMessage = `Cannot connect to ${sshConfig.host}. Check if the host is reachable and SSH is enabled.`;
        } else if (error.message.includes('authentication')) {
            errorMessage = 'SSH authentication failed. Check username and password/key.';
        } else if (error.message.includes('sudo') || error.message.includes('incorrect password')) {
            errorMessage = 'Sudo authentication failed. Check that the SSH password is correct and the user has sudo privileges.';
        } else if (error.message.includes('not in the sudoers')) {
            errorMessage = `User ${sshConfig.username} is not in the sudoers file. Please add sudo privileges for this user.`;
        }

        res.status(500).json({
            success: false,
            message: errorMessage,
            error: error.message
        });
    }
});

// Start the server
app.listen(port, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
    console.log('Access this server from any device on your local network');
});
