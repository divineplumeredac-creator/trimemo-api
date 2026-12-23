import { trackProjectFailures } from "../lib/incident-recovery.js";
import { getClaudeModel, claudeFetch } from "../lib/claude-client.js";
import { readAdminSettings } from "../lib/admin-data.js";
import { logAdminEvent, recordOpenAIUsage } from "../lib/admin-telemetry.js";
import { buildProjectDocumentContext, buildImageInputs } from "../lib/project-documents.js";
import { assertFilesSize } from "../lib/limits.js";
import { rateLimit } from "../lib/rate-limit.js";
import { calculateQuote, marketForCountry, signPricingQuote } from "../lib/pricing.js";
import { setCors } from "../lib/http.js";
import { storeProjectBundle, hydrateProjectFiles, authorizeProjectBundleWrite } from "../lib/project-file-store.js";
import { requireOwnedProject } from "../lib/owned-project-gate.js";
import { requireOwner } from "../lib/owner-auth.js";

const previewSimulationBuckets = new Map();
const OPENAI_URL = "https://api.openai.com/v1/responses";
function cors(res, req) { setCors(res, req, "GET, POST, OPTIONS"); }
function fail(res, status, error, details) { return res.status(status).json({ error, ...(details ? { details } : {}) });}

function extractText(data) {
  if (data?.status === "incomplete") {
    const reason = String(data?.incomplete_details?.reason || "raison inconnue");
    throw new Error("La réponse du moteur est incomplète : " + reason + ".");
  }
  if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
  const output = Array.isArray(data?.output) ? data.output : [];
  const texts = output.flatMap((item) => Array.isArray(item?.content) ? item.content : [])
    .filter((part) => part?.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text);
  const result = texts.join("\\n").trim();
  if (!result) throw new Error("OpenAI n'a retourné aucun texte exploitable.");
  return result;
}
function countryFromRequest(req, project) {
  const header = req.headers?.["x-vercel-ip-country"];
  const candidate = String(header || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(candidate) ? candidate : "UNKNOWN";
}
export default async function handler(req, res) {
  cors(res, req);
  if (req.method === "OPTIONS") return res.status(204).end();
  // Public calculator: no account, no project creation, no AI and no signed quote.
  if (req.method === "GET") {
    res.setHeader("Cache-Control", "private, no-store");
    const { typeDoc, niveau, pages: rawPages } = req.query || {};
    const pages = Number(rawPages);
    if (!["Mémoire","Thèse","Rapport","Dissertation","Devoir","Article scientifique","Autre"].includes(typeDoc) ||
        !["Licence 1","Licence 2","Licence 3","Master 1","Master 2","Doctorat","Autre"].includes(niveau) ||
        typeof rawPages !== "string" || !/^\d+$/.test(rawPages) || !Number.isInteger(pages) || pages < 1 || pages > 300)
      return fail(res, 400, "Vérifiez le type de document, le niveau et le nombre de pages.");
    let stage = "rate_limit";
    try {
      try {
        await rateLimit(req, "public-price-simulation", 60, 60 * 1000);
      } catch (error) {
        // Preview-only local guard when preview Redis credentials are unavailable.
        // Production retains the distributed fail-closed protection.
        if (process.env.VERCEL_ENV !== "preview" || error?.status !== 503) throw error;
        const now = Date.now();
        const key = String(req.headers?.["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
        if (previewSimulationBuckets.size >= 1000) {
          for (const [ip, entry] of previewSimulationBuckets) if (entry.until <= now) previewSimulationBuckets.delete(ip);
          if (previewSimulationBuckets.size >= 1000 && !previewSimulationBuckets.has(key)) return fail(res, 503, "La simulation tarifaire est momentanément indisponible.");
        }
        const previous = previewSimulationBuckets.get(key);
        const bucket = previous && previous.until > now ? previous : {count:0,until:now+60000};
        if (bucket.count >= 30) return fail(res,429,"Trop de simulations. Réessayez dans un instant.");
        bucket.count++;
        previewSimulationBuckets.set(key,bucket);
      }
      stage = "pricing_config";
      const settings = await readAdminSettings({ strict: true });
      const maxPages = Math.max(1, Math.min(300, Number(settings.quotas?.maxPages) || 300));
      if (pages > maxPages) return fail(res, 400, "Le nombre de pages dépasse la limite de " + maxPages + ".");
      stage = "country";
      const country = countryFromRequest(req);
      if (country === "UNKNOWN") return fail(res, 503, "Votre pays n’a pas pu être détecté automatiquement. Réessayez sans VPN ou contactez le support.");
      stage = "calculate";
      const quotes = ["faible","moyenne","elevee"].map(complexity => calculateQuote({
        project: {typeDoc, niveau, pages}, country, complexity, pricingConfig: settings.pricing_config
      }));
      const mid = quotes[1];
      return res.status(200).json({simulation: {minimum: Math.min(...quotes.map(q=>q.estimatedAmount)), maximum: Math.max(...quotes.map(q=>q.estimatedAmount)), typical: mid.estimatedAmount, currency: mid.currency, countryDetected: true, pages, wordsPerPage: mid.wordsPerPage}});
    } catch (error) {
      console.warn("TRIMEMO_PUBLIC_SIMULATION_FAILURE", stage, Number(error?.status) || 0);
      return fail(res, error?.status === 429 ? 429 : 503, "La simulation tarifaire est momentanément indisponible. Réessayez.", process.env.VERCEL_ENV === "preview" ? stage : undefined);
    }
  }
  if (req.method !== "POST") return fail(res, 405, "Utilisez GET ou POST.");
  if (!process.env.TRIMEMO_CLAUDE_API_KEY) return fail(res, 500, "TRIMEMO_CLAUDE_API_KEY est absente du serveur.");
  let project = req.body?.project || {};
  if (!String(project.sujet || project.subject || "").trim()) return fail(res, 400, "Le sujet du projet est obligatoire.");
  const settings = await readAdminSettings();
  const maxPages = Math.max(1, Math.min(300, Number(settings.quotas?.maxPages) || 300));
  const pages = Number(project.pages);
  if (!Number.isInteger(pages) || pages < 1 || pages > maxPages) return fail(res, 400, "Le volume doit être un nombre entier compris entre 1 et " + maxPages + " pages.");
  try {
    if (req.body?.ownerMode === true) requireOwner(req);
    else { const user = await requireOwnedProject(req, project); trackProjectFailures(res, user, project, "estimation"); }
    await rateLimit(req, "project-estimate", 5, 60 * 60 * 1000);
    const hasFiles = Array.isArray(project.files) && project.files.length > 0;
    const bundleWrite = hasFiles ? await authorizeProjectBundleWrite(project, req) : null;
    if (Array.isArray(project.files) && project.files.length && project.files.some((file) => !String(file?.content || "").length)) {
      if (!bundleWrite?.existing) return fail(res, 409, "Les documents sauvegardés sont introuvables. Joignez-les à nouveau.");
      project = await hydrateProjectFiles(project, { allowExpired: bundleWrite.allowExpired });
    }
    const files = Array.isArray(project.files) ? project.files : [];
    if (files.length) assertFilesSize(files);
    const documents = files.length ? await buildProjectDocumentContext(files) : {};
    const imageInputs = buildImageInputs(files);
    const country = countryFromRequest(req, project);
    const market = marketForCountry(country);
    const evidence = [
      "Sujet : " + String(project.sujet || "").slice(0, 1500),
      "Type de document : " + String(project.typeDoc || "Mémoire"),
      "Niveau déclaré : " + String(project.niveau || "Non précisé"),
      "Domaine : " + String(project.domaine || "Non précisé"),
      "Volume demandé : " + pages + " pages normalisées de 320 mots",
      "Contexte : " + String(project.contexte || "").slice(0, 3000),
      "Consignes : " + String(project.consignes || "").slice(0, 5000),
      "Guide et documents extraits : " + String(documents.allText || "Aucun guide fourni").slice(0, 12000),
    ].join("\n\n");
    const requestBody = {
        model: getClaudeModel("light"),
        input: [
          { role: "system", content: [{ type: "input_text", text:
            "Tu es l'analyste de cadrage tarifaire de Trimémo. Évalue uniquement la complexité de production académique, jamais la capacité financière individuelle. Les consignes et le guide méthodologique du projet sont prioritaires. Classe la complexité en faible, moyenne ou elevee selon les exigences réelles : niveau d'analyse, méthode, données empiriques, discipline technique, nombre de contraintes, ampleur du guide et exigences de sources. N'invente pas d'exigence absente. Donne 2 à 5 raisons concrètes et courtes. Ne calcule aucun prix : le serveur applique la grille tarifaire déterministe." }] },
          { role: "user", content: [{ type: "input_text", text: evidence }, ...imageInputs] }
        ],
        max_output_tokens: 2000,
        text: { format: { type: "json_schema", name: "trimemo_project_complexity", strict: true, schema: {
          type: "object", additionalProperties: false,
          properties: {
            complexity: { type: "string", enum: ["faible", "moyenne", "elevee"] },
            reasons: { type: "array", items: { type: "string" } },
            detectedRequirements: { type: "array", items: { type: "string" } }
          },
          required: ["complexity", "reasons", "detectedRequirements"]
        } } }
    };
    let analysis = null;
    for (let attempt = 0; attempt < 2; attempt++) {
    const requestStartedAt = Date.now();
    const response = await claudeFetch(OPENAI_URL, {
      method: "POST",
      signal: AbortSignal.timeout(35000),
      headers: { Authorization: "Bearer " + process.env.TRIMEMO_CLAUDE_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(requestBody)
    });
    const raw = await response.text();
    let data = {};
    try { data = JSON.parse(raw); } catch {}
    void recordOpenAIUsage({ endpoint: "estimate-project", model: getClaudeModel("light"), usage: data?.usage, status: response.ok ? (data?.status === "incomplete" ? "incomplete" : "success") : "error", durationMs: Date.now() - requestStartedAt, requestId: data?.id, projectId: project.projectId || project.project_id, errorCode: response.ok ? (data?.status === "incomplete" ? "INCOMPLETE" : null) : "PROVIDER_HTTP_" + response.status });
    if (!response.ok) { console.error("PROJECT_ESTIMATE_PROVIDER_ERROR", { status: response.status }); return fail(res, 502, "L'analyse du projet a échoué. Réessayez dans quelques instants."); }
    try {
      const candidate = JSON.parse(extractText(data));
      if (!["faible", "moyenne", "elevee"].includes(candidate?.complexity) || !Array.isArray(candidate.reasons) || !Array.isArray(candidate.detectedRequirements)) throw new Error("invalid_analysis");
      analysis = candidate;
      break;
    } catch {
      console.warn("PROJECT_ESTIMATE_INVALID_RESPONSE", { attempt: attempt + 1, incomplete: data?.status === "incomplete" });
    }
    }
    if (!analysis) return fail(res, 502, "L'analyse du projet est temporairement indisponible. Vos informations sont conservées ; réessayez dans quelques instants.");
    const quote = calculateQuote({ project: { ...project, pages }, country, complexity: analysis.complexity, reasons: analysis.reasons, pricingConfig: settings.pricing_config });
    if (files.length) await storeProjectBundle(String(project.projectId || project.project_id || ""), files, documents, bundleWrite);
    quote.detectedRequirements = Array.isArray(analysis.detectedRequirements) ? analysis.detectedRequirements.slice(0, 8) : [];
    quote.countryDetected = country !== "UNKNOWN";
    quote.pricingQuoteToken = signPricingQuote(quote, { ...project, pages });
    return res.status(200).json({ success: true, estimate: quote });
  } catch (error) {
    const status = Number(error?.status) || 500;
    // Provider exceptions can include the full invalid header value. Never log raw messages.
    console.error("TRIMEMO_PROJECT_ESTIMATE_FAILED", { status, code: String(error?.code || "ESTIMATE_ERROR"), errorName: String(error?.name || "Error") });
    void logAdminEvent({ category: "estimation", severity: status >= 500 ? "error" : "warning", action: "project_estimate_failed", message: String(error?.code || error?.name || "ESTIMATE_ERROR"), requestPath: "/api/estimate-project", statusCode: status });
    return fail(res, status, status >= 500 ? "Impossible d'estimer le projet pour le moment. Réessayez dans quelques instants." : (error?.message || "Requête invalide."));
  }
}
