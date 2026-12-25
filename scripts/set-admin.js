// scripts/set-admin.js
// Usage: node scripts/set-admin.js <uid> [grant|revoke]
const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

initializeApp({
  credential: applicationDefault(),
});

async function main() {
  const [uid, action = "grant"] = process.argv.slice(2);
  if (!uid) {
    console.error("Usage: node scripts/set-admin.js <uid> [grant|revoke]");
    process.exit(1);
  }

  const auth = getAuth();
  const user = await auth.getUser(uid);
  const claims = { ...(user.customClaims || {}) };

  if (action === "grant") {
    claims.admin = true;
  } else if (action === "revoke") {
    delete claims.admin;
  } else {
    console.error("Action invalide : grant ou revoke");
    process.exit(1);
  }

  await auth.setCustomUserClaims(uid, claims);
  await auth.revokeRefreshTokens(uid);

  console.log(`✅ ${action} admin pour ${uid} (${user.email || "sans email"})`);
  console.log("⚠️  L'utilisateur doit se reconnecter pour que le claim soit pris en compte.");
}

main().catch((err) => {
  console.error("❌ Erreur:", err.message);
  process.exit(1);
});