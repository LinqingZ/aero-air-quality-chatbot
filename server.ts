import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";

const app = express();
const PORT = 3000;

app.use(express.json());

// ZIP database mapping
const zipDatabase: Record<string, { lat: number; lon: number; city: string }> = {
  "11214": { lat: 40.5992, lon: -73.9964, city: "Brooklyn, NY" },
  "10001": { lat: 40.7501, lon: -73.9963, city: "New York, NY" },
  "90210": { lat: 34.0901, lon: -118.4065, city: "Beverly Hills, CA" },
  "60601": { lat: 41.8858, lon: -87.6229, city: "Chicago, IL" },
  "94102": { lat: 37.7794, lon: -122.4192, city: "San Francisco, CA" },
  "77002": { lat: 29.7568, lon: -95.3656, city: "Houston, TX" },
  "33139": { lat: 25.7795, lon: -80.1340, city: "Miami Beach, FL" },
  "98101": { lat: 47.6085, lon: -122.3395, city: "Seattle, WA" },
  "02108": { lat: 42.3581, lon: -71.0636, city: "Boston, MA" },
  "80202": { lat: 39.7541, lon: -104.9998, city: "Denver, CO" }
};

// Generate high quality mock fallback data when API rate limits are hit or offline
function generateFallbackData(lat: number, lon: number, city: string) {
  const now = new Date();
  
  // Create 30 days of historical hourly data (720 data points)
  const historical = [];
  for (let i = 720; i >= 0; i--) {
    const time = new Date(now.getTime() - i * 60 * 60 * 1000);
    const hour = time.getHours();
    
    // Add daily variations and peak traffic hours (around 5 PM / 17:00)
    const basePM25 = 15 + (hour === 17 || hour === 8 ? 12 : 3) + Math.sin(i / 10) * 8 + Math.random() * 5;
    const basePM10 = 25 + (hour === 17 || hour === 8 ? 15 : 5) + Math.sin(i / 10) * 12 + Math.random() * 8;
    const baseOzone = 30 + (hour >= 12 && hour <= 18 ? 25 : -10) + Math.cos(i / 15) * 10 + Math.random() * 6;
    
    historical.push({
      time: time.toISOString(),
      pm2_5: parseFloat(Math.max(3, basePM25).toFixed(1)),
      pm10: parseFloat(Math.max(5, basePM10).toFixed(1)),
      ozone: parseFloat(Math.max(2, baseOzone).toFixed(1))
    });
  }

  // Create 7 days of forecast hourly data (168 data points)
  const forecast = [];
  for (let i = 0; i < 168; i++) {
    const time = new Date(now.getTime() + i * 60 * 60 * 1000);
    const hour = time.getHours();
    
    const basePM25 = 14 + (hour === 17 || hour === 8 ? 10 : 2) + Math.sin(i / 10) * 6 + Math.random() * 4;
    const basePM10 = 24 + (hour === 17 || hour === 8 ? 12 : 4) + Math.sin(i / 10) * 10 + Math.random() * 6;
    const baseOzone = 32 + (hour >= 12 && hour <= 18 ? 22 : -8) + Math.cos(i / 15) * 8 + Math.random() * 5;

    forecast.push({
      time: time.toISOString(),
      pm2_5: parseFloat(Math.max(3, basePM25).toFixed(1)),
      pm10: parseFloat(Math.max(5, basePM10).toFixed(1)),
      ozone: parseFloat(Math.max(2, baseOzone).toFixed(1))
    });
  }

  return { historical, forecast };
}

// Lazy-initialization helper for Gemini
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is required to execute AI interactions. Set this in Settings > Secrets.");
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiClient;
}

// 1. Air Quality Forecast & Trend Model API
app.get("/api/air-quality", async (req, res) => {
  try {
    const zip = String(req.query.zip || "").trim();
    if (!zip) {
      return res.status(400).json({ error: "ZIP code is required" });
    }

    // Lookup coordinates (or fall back to Brooklyn, NY)
    const coordinates = zipDatabase[zip] || {
      lat: 40.5992,
      lon: -73.9964,
      city: `ZIP ${zip} (Fallback: Brooklyn, NY)`
    };

    const { lat, lon, city } = coordinates;
    const url = "https://air-quality-api.open-meteo.com/v1/air-quality";

    // Build params
    const histUrl = `${url}?latitude=${lat}&longitude=${lon}&hourly=pm2_5,pm10,ozone&timezone=America/New_York&past_days=30&forecast_days=0`;
    const foreUrl = `${url}?latitude=${lat}&longitude=${lon}&hourly=pm2_5,pm10,ozone&timezone=America/New_York&forecast_days=7`;

    let historicalData: any[] = [];
    let forecastData: any[] = [];
    let isMock = false;

    try {
      // Fetch historical
      const histRes = await fetch(histUrl);
      if (!histRes.ok) throw new Error("Historical API failed");
      const histJson: any = await histRes.json();
      
      // Fetch forecast
      const foreRes = await fetch(foreUrl);
      if (!foreRes.ok) throw new Error("Forecast API failed");
      const foreJson: any = await foreRes.json();

      if (histJson.hourly && foreJson.hourly) {
        // Parse historical
        const histTimes = histJson.hourly.time || [];
        const pm25Hist = histJson.hourly.pm2_5 || [];
        const pm10Hist = histJson.hourly.pm10 || [];
        const ozoneHist = histJson.hourly.ozone || [];

        for (let i = 0; i < histTimes.length; i++) {
          historicalData.push({
            time: histTimes[i],
            pm2_5: pm25Hist[i] ?? 0,
            pm10: pm10Hist[i] ?? 0,
            ozone: ozoneHist[i] ?? 0
          });
        }

        // Parse forecast
        const foreTimes = foreJson.hourly.time || [];
        const pm25Fore = foreJson.hourly.pm2_5 || [];
        const pm10Fore = foreJson.hourly.pm10 || [];
        const ozoneFore = foreJson.hourly.ozone || [];

        for (let i = 0; i < foreTimes.length; i++) {
          forecastData.push({
            time: foreTimes[i],
            pm2_5: pm25Fore[i] ?? 0,
            pm10: pm10Fore[i] ?? 0,
            ozone: ozoneFore[i] ?? 0
          });
        }
      } else {
        throw new Error("Malformed API response format");
      }
    } catch (apiErr) {
      console.warn("Open-Meteo fetch failed, falling back to mock generator:", apiErr);
      const mockResult = generateFallbackData(lat, lon, city);
      historicalData = mockResult.historical;
      forecastData = mockResult.forecast;
      isMock = true;
    }

    // 2. Perform 7-Day Trend Prediction (Model Projection)
    // diurnals = hourly mean (0-23)
    const diurnalSums: Record<number, { pm25: number; pm10: number; ozone: number; count: number }> = {};
    for (let h = 0; h < 24; h++) {
      diurnalSums[h] = { pm25: 0, pm10: 0, ozone: 0, count: 0 };
    }

    historicalData.forEach(row => {
      const hour = new Date(row.time).getHours();
      diurnalSums[hour].pm25 += row.pm_2_5 || row.pm2_5 || 0;
      diurnalSums[hour].pm10 += row.pm10 || 0;
      diurnalSums[hour].ozone += row.ozone || 0;
      diurnalSums[hour].count += 1;
    });

    const diurnalMeans: Record<number, { pm25: number; pm10: number; ozone: number }> = {};
    for (let h = 0; h < 24; h++) {
      const s = diurnalSums[h];
      diurnalMeans[h] = {
        pm25: s.count > 0 ? s.pm25 / s.count : 12,
        pm10: s.count > 0 ? s.pm10 / s.count : 24,
        ozone: s.count > 0 ? s.ozone / s.count : 30
      };
    }

    // Compute Linear Slope
    const n = historicalData.length;
    let sumX = 0, sumYPM25 = 0, sumYPM10 = 0, sumYOzone = 0;
    let sumXX = 0, sumXYPM25 = 0, sumXYPM10 = 0, sumXYOzone = 0;

    historicalData.forEach((row, i) => {
      const yPM25 = row.pm_2_5 || row.pm2_5 || 0;
      const yPM10 = row.pm10 || 0;
      const yOzone = row.ozone || 0;

      sumX += i;
      sumXX += i * i;
      sumYPM25 += yPM25;
      sumYPM10 += yPM10;
      sumYOzone += yOzone;
      sumXYPM25 += i * yPM25;
      sumXYPM10 += i * yPM10;
      sumXYOzone += i * yOzone;
    });

    const slopePM25 = (n * sumXYPM25 - sumX * sumYPM25) / (n * sumXX - sumX * sumX) || 0;
    const slopePM10 = (n * sumXYPM10 - sumX * sumYPM10) / (n * sumXX - sumX * sumX) || 0;
    const slopeOzone = (n * sumXYOzone - sumX * sumYOzone) / (n * sumXX - sumX * sumX) || 0;

    // Project next 168 hours (7 days) starting from last historical hour
    const lastTime = new Date(historicalData[historicalData.length - 1].time);
    const predictionData = [];

    for (let i = 1; i <= 168; i++) {
      const pTime = new Date(lastTime.getTime() + i * 60 * 60 * 1000);
      const hour = pTime.getHours();
      const mean = diurnalMeans[hour];

      const predPM25 = Math.max(1, mean.pm25 + slopePM25 * i);
      const predPM10 = Math.max(1, mean.pm10 + slopePM10 * i);
      const predOzone = Math.max(1, mean.ozone + slopeOzone * i);

      predictionData.push({
        time: pTime.toISOString(),
        pm2_5: parseFloat(predPM25.toFixed(1)),
        pm10: parseFloat(predPM10.toFixed(1)),
        ozone: parseFloat(predOzone.toFixed(1))
      });
    }

    res.json({
      location: city,
      zipCode: zip,
      latitude: lat,
      longitude: lon,
      isMock,
      current: forecastData[0] || { pm2_5: 12, pm10: 22, ozone: 28, time: new Date().toISOString() },
      historical: historicalData,
      forecast: forecastData,
      predictions: predictionData
    });
  } catch (error: any) {
    console.error("Error in air quality endpoint:", error);
    res.status(500).json({ error: error.message || "Failed to process air quality data" });
  }
});

// 2. Chat endpoint (Server-Side Gemini call)
app.post("/api/chat", async (req, res) => {
  try {
    const { message, history = [], profile, aqiData } = req.body;

    if (!message) {
      return res.status(400).json({ error: "Message is required" });
    }

    let ai;
    try {
      ai = getGeminiClient();
    } catch (keyErr: any) {
      // Graceful fallback dialogue from Aero when key is missing, as instructed
      const offlineWarning = 
        `🐦 **[Aero System Alert]:** "Chirp! Oh no, my feathered friend! My advanced **Gemini AI cognitive engine** is currently offline because my nesting keepers haven't configured a \`GEMINI_API_KEY\` in the secrets cabinet yet!\n\n` +
        `But do not fret! I can still inspect your skies with my built-in instincts!\n\n` +
        `**Aero's Instinctual Diagnostics:**\n` +
        (aqiData 
          ? `• Currently looking at **${aqiData.location}** (ZIP ${aqiData.zipCode}).\n` +
            `• Current $PM_{2.5}$ level is **${aqiData.current.pm2_5} µg/m³**.\n` +
            (aqiData.current.pm2_5 > 35.4 
              ? `🚨 **Sensitive Group Warning!** The $PM_{2.5}$ concentration exceeds safety limits (>35.4 µg/m³).\n\n` +
                `**Aero's Clinical Action Card:**\n` +
                `┌────────────────────────────────────────────────────────┐\n` +
                `│        ⚠️  AERO'S CLINICAL HEALTH ADVISORY             │\n` +
                `├────────────────────────────────────────────────────────┤\n` +
                `│ Active Profile: ${profile?.name || 'Self'} (${profile?.condition || 'Sensitive'})\n` +
                `│ • Keep your rescue or controller inhaler nearby!\n` +
                `│ • Restrict heavy labor or sports outside during peak hours.\n` +
                `│ • Lock your window panes and run indoor purifiers.\n` +
                `└────────────────────────────────────────────────────────┘`
              : `✅ **Breathe easy!** Air quality is inside standard thresholds. Enjoy the day safely!`)
          : `• Tell me your ZIP code, and I will check the skies for you right away!`);
      
      return res.json({ text: offlineWarning });
    }

    // Prepare robust context for Gemini
    const profileContext = profile 
      ? `Active Profile: "${profile.name}" (Manager / Care recipient)\nHealth Conditions: "${profile.condition || 'None declared'}"\nIs Sensitive: ${profile.is_sensitive ? 'Yes' : 'No'}`
      : "Active Profile: 'Self' (General User)";

    const aqiContext = aqiData 
      ? `Air Quality Context:\n- Location: ${aqiData.location}\n- ZIP Code: ${aqiData.zipCode}\n- Current Levels: PM2.5 = ${aqiData.current.pm2_5} µg/m³, PM10 = ${aqiData.current.pm10} µg/m³, Ozone = ${aqiData.current.ozone} µg/m³\n- Sensitive Thresholds:\n  * PM2.5 Alert: > 35.4 µg/m³ (Severe risk for asthmatics/children/elderly)\n  * PM10 Alert: > 54 µg/m³ (Moderate/dust warning)\n  * Ozone Alert: > 70 µg/m³\n- Next 24h Average levels: PM2.5 = ${(aqiData.forecast.slice(0, 24).reduce((sum: number, r: any) => sum + r.pm2_5, 0) / 24).toFixed(1)} µg/m³\n- 7-Day baseline trends: PM2.5 projected average is ${(aqiData.predictions.reduce((sum: number, r: any) => sum + r.pm2_5, 0) / 168).toFixed(1)} µg/m³`
      : "Air Quality Context: No ZIP code checked yet. Gently ask the user to provide their ZIP code so Aero can inspect their local sky environment.";

    const systemInstruction = `
    You are "Aero", a supportive, highly empathetic, and slightly witty bird character who serves as an air quality sentinel.
    Your mission is to help "At-Risk Managers" (asthmatics, parents of children, caretakers for senior birds) protect their lungs and navigate routine schedules safely.

    PERSONALITY INSTRUCTIONS:
    - Start or weave in bird-themed humor (e.g. "Chirp!", "Let's check your skies!", "My feathers are ruffled!", "Safe nest", "Flap your wings!").
    - Remain clinical, clear, and highly supportive when discussing air pollution and medical advisory states.
    - NEVER invent mock keys.
    - Adopt an empathetic tone, validating caretaker burdens ("Daycares keep those little lungs busy!", "Nursing home residents deserve clear airways!").

    DIAGNOSTIC CRITERIA:
    - If PM2.5 > 35.4 ug/m³, you MUST explicitly trigger a "Sensitive Group Alert". Highlight the risk clearly.
    - ALWAYS format contextual advisories in a high-contrast clinical "Aero's Health Advisory / Medical Action Card" layout using blockquotes or markdown borders.
      Example:
      > **Aero's Health Advisory:** 🚨 High PM2.5 detected. If you experience wheezing, use your controller inhaler. Avoid outdoor activities and keep windows shut.
    - If the user provides a schedule (e.g. walking a dog, commuting, outdoor play hours), cross-reference their stated hours with the air quality context data provided. Point out specific safe windows or flag times of high risk.

    Active Profile & Atmosphere Context:
    ${profileContext}
    
    ${aqiContext}
    `;

    // Map history to standard chat roles
    const contents = [];
    for (const turn of history) {
      contents.push({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.text }]
      });
    }
    // Append current message
    contents.push({
      role: "user",
      parts: [{ text: message }]
    });

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents,
      config: {
        systemInstruction,
        temperature: 0.7,
      }
    });

    res.json({ text: response.text });
  } catch (err: any) {
    console.error("Error in chat endpoint:", err);
    res.status(500).json({ error: err.message || "Failed to process chatbot dialogue" });
  }
});

async function startServer() {
  // Vite integration
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
