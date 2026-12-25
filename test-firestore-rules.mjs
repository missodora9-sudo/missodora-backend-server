import { readFileSync } from "node:fs";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import { doc, getDoc, updateDoc, setDoc } from "firebase/firestore";

const projectId = "demo-no-project";
const host = "127.0.0.1";
const port = 8180;
const suffix = Date.now().toString();
const uid = 'test-uid-reutilise-' + suffix;
const otherUid = 'test-uid-different-' + suffix;
const commandeId = `test-regles-${suffix}`;
const profilePath = `users/${uid}`;
const commandePath = `commandes/${commandeId}`;

const rules = readFileSync(
  new URL("./firestore.rules", import.meta.url),
  "utf8"
);

let env;

async function verifier(label, test) {
  try {
    await test();
    console.log(label.includes("(FAILLE)") ? `FAILLE CONFIRMÉE (comportement reproduit) : ${label}` : `CONTRÔLE CONFORME : ${label}`);
  } catch (error) {
    console.error(`ÉCHEC : ${label}`);
    console.error(error.message);
    process.exitCode = 1;
  }
}

try {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { host, port, rules }
  });

  const generationA = env.authenticatedContext(uid, {
    missodoraGeneration: "generation-A"
  });

  const generationB = env.authenticatedContext(uid, {
    missodoraGeneration: "generation-B"
  });

  const autreCompte = env.authenticatedContext(otherUid);

  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();

    await setDoc(doc(db, commandePath), {
      id: commandeId,
      userId: uid,
      statut: "en_attente",
      total: 25,
      articles: [],
      clientSnapshot: {}
    });

    await setDoc(doc(db, profilePath), {
      email: "ancien-compte@example.test",
      prenom: "Identite A",
      nom: "Test",
      isGuest: false,
      emailContactVerified: false,
      verifiedContactEmail: null,
      emailContactVerifiedAt: null
    });
  });

  await verifier(
    "A — le propriétaire initial lit sa commande",
    () => assertSucceeds(
      getDoc(doc(generationA.firestore(), commandePath))
    )
  );

  await verifier(
    "Autre UID — lecture de la commande refusée",
    () => assertFails(
      getDoc(doc(autreCompte.firestore(), commandePath))
    )
  );

  await verifier(
    "B avec le même UID — lecture de la commande ancienne autorisée (FAILLE)",
    () => assertSucceeds(
      getDoc(doc(generationB.firestore(), commandePath))
    )
  );

  await verifier(
    "B avec le même UID — lecture de l'ancien profil autorisée (FAILLE)",
    () => assertSucceeds(
      getDoc(doc(generationB.firestore(), profilePath))
    )
  );

  await verifier(
    "B avec le même UID — modification de l'ancien profil autorisée (FAILLE)",
    () => assertSucceeds(
      updateDoc(doc(generationB.firestore(), profilePath), {
        prenom: "Identite B"
      })
    )
  );

  await verifier(
    "Autre UID — lecture du profil refusée",
    () => assertFails(
      getDoc(doc(autreCompte.firestore(), profilePath))
    )
  );
} catch (error) {
  console.error("ERREUR D'INITIALISATION :", error);
  process.exitCode = 1;
} finally {
  if (env) {
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      const { deleteDoc } = await import("firebase/firestore");
      await deleteDoc(doc(db, commandePath));
      await deleteDoc(doc(db, profilePath));
    }).catch((error) => {
      console.error("Nettoyage incomplet :", error.message);
      process.exitCode = 1;
    });

    await env.cleanup();
  }
}



