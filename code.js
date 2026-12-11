const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

// Configuration
const DOWNLOAD_DIR = './downloads';
if (!fs.existsSync(DOWNLOAD_DIR)) fs.mkdirSync(DOWNLOAD_DIR);

/**
 * Generic DRM Remover using FFmpeg
 * This handles Widevine and FairPlay if you provide the correct key URL format.
 */
function removeDRM(inputFile, outputFile, keyId, keyValue) {
    return new Promise((resolve, reject) => {
        // Construct the key argument for FFmpeg
        // Format: key=KEY_ID:KEY_VALUE
        const keyArg = `key=${keyId}:${keyValue}`;

        console.log(`Starting DRM removal for ${inputFile}...`);
        
        const ffmpegCmd = `ffmpeg -i "${inputFile}" -c copy -bsf:a aac_adtstoasc -key "${keyArg}" "${outputFile}"`;

        exec(ffmpegCmd, (error, stdout, stderr) => {
            if (error) {
                console.error(`Error: ${error.message}`);
                reject(error);
                return;
            }
            if (stderr) {
                console.warn(`FFmpeg Warnings: ${stderr}`);
            }
            console.log(`Success: DRM removed. Saved to ${outputFile}`);
            resolve(outputFile);
        });
    });
}

/**
 * Specific Handler for Tidal (Marlin DRM / Widevine-like)
 * Tidal often uses DASH streaming with separate audio/video tracks.
 */
async function downloadAndDecryptTidal(trackUrl, apiKey) {
    try {
        // 1. Fetch Track Metadata & Manifest
        const response = await axios.get(`https://tidal.com/browse/track/${trackUrl}`, {
            headers: { 'Authorization': `Bearer ${apiKey}` }
        });
        
        const manifestUrl = response.data.manifest_url; // Example URL
        
        // 2. Download the DASH Manifest (XML)
        const manifest = await axios.get(manifestUrl);
        const xmlData = manifest.data;

        // 3. Parse XML to find Segment URLs and Key ID
        // Note: In real production, use an XML parser like 'xml2js'
        const keyId = extractKeyIdFromXml(xmlData); 
        const segmentUrl = extractSegmentUrlFromXml(xmlData);

        // 4. Download the encrypted segment
        const tempFile = path.join(DOWNLOAD_DIR, 'temp_encrypted.ts');
        await axios.get(segmentUrl, { responseType: 'stream', destination: tempFile });

        // 5. Decrypt using the key
        const outputFile = path.join(DOWNLOAD_DIR, 'tidal_track.flac');
        await removeDRM(tempFile, outputFile, keyId, response.data.key_value);

        // Cleanup
        fs.unlinkSync(tempFile);
        return outputFile;

    } catch (error) {
        console.error("Tidal DRM Removal Failed:", error);
        throw error;
    }
}

/**
 * Specific Handler for Qobuz (AES-128)
 * Qobuz uses simple AES-128 encryption where the key is often in the metadata.
 */
async function downloadAndDecryptQobuz(trackId, appToken) {
    try {
        // 1. Get Track Info
        const response = await axios.get(`https://www.qobuz.com/api/json/0.2/track/get`, {
            params: { track_id: trackId, app_id: 'YOUR_APP_ID', user_token: appToken }
        });

        const track = response.data.track;
        const streamUrl = track.file_url; // Direct stream URL
        const key = track.key; // The AES key

        // 2. Download the encrypted stream
        const tempFile = path.join(DOWNLOAD_DIR, 'temp_encrypted.mp3');
        await axios.get(streamUrl, { responseType: 'stream', destination: tempFile });

        // 3. Decrypt
        const outputFile = path.join(DOWNLOAD_DIR, 'qobuz_track.flac');
        // For AES-128, FFmpeg needs the IV and Key
        await removeDRM(tempFile, outputFile, track.key_id, track.key);

        fs.unlinkSync(tempFile);
        return outputFile;

    } catch (error) {
        console.error("Qobuz DRM Removal Failed:", error);
        throw error;
    }
}

// Helper: Extract Key ID from XML (Simplified)
function extractKeyIdFromXml(xml) {
    // Regex to find key ID in Widevine/FairPlay manifests
    const match = xml.match(/id="([^"]+)"/);
    return match ? match[1] : null;
}

// Helper: Extract Segment URL from XML (Simplified)
function extractSegmentUrlFromXml(xml) {
    const match = xml.match(/<BaseURL>(.*?)<\/BaseURL>/);
    return match ? match[1] : null;
}

// Example Usage
(async () => {
    // Example: Remove DRM from a Tidal track
    // const tidalResult = await downloadAndDecryptTidal('12345678', 'TIDAL_API_KEY');
    
    // Example: Remove DRM from a Qobuz track
    // const qobuzResult = await downloadAndDecryptQobuz('12345678', 'QOBUZ_TOKEN');

    console.log("DRM Remover Ready. Connect your API keys.");
})();