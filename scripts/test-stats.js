// scripts/test-stats.js
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const sa = require("../serviceAccountKey.json");

initializeApp({ credential: cert(sa) });

const ADMIN_UID = "RjXNXKxqjUfOdzeR5rD1pvFYLkL2";
const BASE_URL = "http://localhost:10000";

async function getToken() {
  const customToken = await getAuth().createCustomToken(ADMIN_UID, { admin: true });
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${process.env.FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    },
  );
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()).idToken;
}

async function main() {
  const token = await getToken();
  console.log("✅ Token obtenu");

  const response = await fetch(`${BASE_URL}/admin/stats`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json();
  console.log("Status:", response.status);
  console.log(JSON.stringify(data, null, 2));
}

main().catch((err) => {
  console.error("❌ Erreur:", err.message);
  process.exit(1);
});