// scripts/test-pagination.js
// Teste GET /admin/orders avec pagination curseur.
// Usage: node scripts/test-pagination.js

const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const sa = require("../serviceAccountKey.json");

initializeApp({ credential: cert(sa) });

const ADMIN_UID = "RjXNXKxqjUfOdzeR5rD1pvFYLkL2";
const BASE_URL = "http://localhost:10000";

async function getToken() {
  // Crée un custom token pour l'admin, puis l'échange contre un ID token
  const customToken = await getAuth().createCustomToken(ADMIN_UID, {
    admin: true,
  });
  // Firebase Auth REST API pour échanger le custom token contre un ID token
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${process.env.FIREBASE_API_KEY || "AIzaSyDummyKeyForLocalTest"}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    },
  );
  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Impossible d'obtenir un ID token: ${err}`);
  }
  const data = await response.json();
  return data.idToken;
}

async function callApi(path, token) {
  const response = await fetch(`${BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function main() {
  console.log("1. Obtention d'un ID token admin...");
  const token = await getToken();
  console.log("   ✅ Token obtenu (longueur:", token.length, ")");

  console.log("\n2. GET /admin/orders?limit=2");
  const page1 = await callApi("/admin/orders?limit=2", token);
  console.log("   Status:", page1.status);
  console.log("   Nombre de commandes:", page1.data.orders?.length ?? "N/A");
  console.log("   nextCursor:", page1.data.nextCursor ?? "(aucun)");
  console.log("   IDs:", page1.data.orders?.map((o) => o.id).join(", ") ?? "(aucun)");

  if (page1.data.nextCursor) {
    console.log("\n3. GET /admin/orders?limit=2&cursor=" + page1.data.nextCursor);
    const page2 = await callApi(
      `/admin/orders?limit=2&cursor=${encodeURIComponent(page1.data.nextCursor)}`,
      token,
    );
    console.log("   Status:", page2.status);
    console.log("   Nombre de commandes:", page2.data.orders?.length ?? "N/A");
    console.log("   nextCursor:", page2.data.nextCursor ?? "(aucun)");
    console.log("   IDs:", page2.data.orders?.map((o) => o.id).join(", ") ?? "(aucun)");

    const ids1 = new Set((page1.data.orders || []).map((o) => o.id));
    const ids2 = (page2.data.orders || []).map((o) => o.id);
    const overlap = ids2.filter((id) => ids1.has(id));
    console.log("\n4. Vérification :");
    console.log("   Chevauchement entre page 1 et page 2:", overlap.length === 0 ? "✅ aucun" : "❌ " + overlap.join(", "));
  } else {
    console.log("\n3. Pas de nextCursor → une seule page (normal si peu de commandes)");
  }
}

main().catch((err) => {
  console.error("❌ Erreur:", err.message);
  process.exit(1);
});