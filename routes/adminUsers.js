const express = require("express");
const { identifiantClientAdmin } = require("../services/adminClientOrdersUtils");

const LIMITE_DEFAUT_LISTE_USERS = 100;
const LIMITE_MAX_LISTE_USERS = 1000;
const TAILLE_LOT_PROFILS = 100;

function toISO(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "object" && typeof value.seconds === "number") {
    return new Date(value.seconds * 1000).toISOString();
  }
  return null;
}

function parserLimiteListe(valeur) {
  if (valeur === undefined) {
    return { ok: true, limit: LIMITE_DEFAUT_LISTE_USERS };
  }
  if (typeof valeur !== "string") {
    return { ok: false };
  }
  if (!/^\d+$/.test(valeur)) {
    return { ok: false };
  }
  const n = Number(valeur);
  if (!Number.isInteger(n) || n < 1 || n > LIMITE_MAX_LISTE_USERS) {
    return { ok: false };
  }
  return { ok: true, limit: n };
}

function parserPageToken(valeur) {
  if (valeur === undefined || valeur === "") {
    return { ok: true, pageToken: undefined };
  }
  if (typeof valeur !== "string") {
    return { ok: false };
  }
  return { ok: true, pageToken: valeur };
}

function estErreurJetonPagination(error) {
  const code = String((error && error.code) || "").toLowerCase();
  return (
    code === "auth/invalid-page-token" ||
    code === "invalid-page-token" ||
    code.endsWith("/invalid-page-token")
  );
}

function texteProfilOuNul(valeur) {
  return typeof valeur === "string" ? valeur : null;
}

function formaterAdresseProfil(valeur) {
  if (!valeur || typeof valeur !== "object" || Array.isArray(valeur)) {
    return null;
  }
  return {
    adresse: texteProfilOuNul(valeur.adresse),
    ville: texteProfilOuNul(valeur.ville),
    codePostal: texteProfilOuNul(valeur.codePostal),
  };
}

function estErreurAuthIntrouvable(error) {
  return String((error && error.code) || "") === "auth/user-not-found";
}

function formaterUtilisateurFiche(user, profileDoc) {
  const base = formaterUtilisateurListe(user, profileDoc);
  const profileExists = Boolean(profileDoc && profileDoc.exists);
  const profileData = profileExists ? profileDoc.data() || {} : {};

  return {
    ...base,
    telephone: texteProfilOuNul(profileData.telephone),
    adresse: formaterAdresseProfil(profileData.adresse),
    avatar: texteProfilOuNul(profileData.avatar),
    createdAt: toISO(profileData.createdAt),
    isGuest: profileExists ? profileData.isGuest === true : false,
  };
}

function emailNormaliseComparaison(valeur) {
  if (typeof valeur !== "string") return "";
  return valeur.trim().toLowerCase();
}

function formaterUtilisateurListe(user, profileDoc) {
  const profileExists = Boolean(profileDoc && profileDoc.exists);
  const profileData = profileExists ? profileDoc.data() || {} : {};

  const contactEmailCompare = emailNormaliseComparaison(profileData.email);
  const verifiedContactEmailCompare = emailNormaliseComparaison(
    profileData.verifiedContactEmail,
  );

  return {
    uid: user.uid,
    email: user.email || null,
    displayName: user.displayName || null,
    disabled: user.disabled,

    // Vérification de connexion Firebase
    emailVerified: user.emailVerified,

    // Vérification de l'adresse de contact par Brevo
    emailContactVerified:
      profileData.emailContactVerified === true &&
      contactEmailCompare !== "" &&
      contactEmailCompare === verifiedContactEmailCompare,

    contactEmail: texteProfilOuNul(profileData.email),
    verifiedContactEmail: texteProfilOuNul(profileData.verifiedContactEmail),
    emailContactVerifiedAt: toISO(profileData.emailContactVerifiedAt),

    creationTime: toISO(user.metadata.creationTime),
    lastSignInTime: toISO(user.metadata.lastSignInTime),
    isAdmin: user.customClaims?.admin === true,

    profileExists,
    prenom: texteProfilOuNul(profileData.prenom),
    nom: texteProfilOuNul(profileData.nom),
  };
}

async function lireProfilsParLots(db, uids) {
  if (uids.length === 0) return [];

  const refs = uids.map((uid) => db.collection("users").doc(uid));
  const snapshots = [];

  for (let i = 0; i < refs.length; i += TAILLE_LOT_PROFILS) {
    const lot = refs.slice(i, i + TAILLE_LOT_PROFILS);
    const docs = await db.getAll(...lot);
    snapshots.push(...docs);
  }

  return snapshots;
}

function creerRouteurAdminUsers({ db, adminAuth, requireAdmin, logAdminAction }) {
  const router = express.Router();

  // =====================================================
  // 👑 ESPACE ADMINISTRATEUR
  // =====================================================

  // 📋 LISTE DES UTILISATEURS
  router.get("/admin/users", requireAdmin, async (req, res) => {
    try {
      const limite = parserLimiteListe(req.query.limit);
      if (!limite.ok) {
        return res.status(400).json({
          error: "Paramètre limit invalide",
        });
      }

      // Vérifier Firestore avant de récupérer les utilisateurs
      if (!db) {
        return res.status(503).json({
          error: "Base de données Firestore indisponible",
        });
      }

      const jeton = parserPageToken(req.query.pageToken);
      if (!jeton.ok) {
        return res.status(400).json({
          error: "Jeton de pagination invalide",
        });
      }

      const result = await adminAuth.listUsers(limite.limit, jeton.pageToken);
      const profils = await lireProfilsParLots(
        db,
        result.users.map((user) => user.uid),
      );

      if (profils.length !== result.users.length) {
        throw new Error("Lecture des profils Firestore incomplète");
      }

      const users = result.users.map((user, index) =>
        formaterUtilisateurListe(user, profils[index]),
      );

      return res.json({
        success: true,
        users,
        nextPageToken: result.pageToken || null,
      });
    } catch (error) {
      console.error("Erreur liste utilisateurs:", error);

      if (estErreurJetonPagination(error)) {
        return res.status(400).json({
          error: "Jeton de pagination invalide",
        });
      }

      return res.status(500).json({
        error: "Impossible de récupérer les utilisateurs",
      });
    }
  });

  // 👤 FICHE CLIENT
  router.get("/admin/users/:uid", requireAdmin, async (req, res) => {
    try {
      const uid = identifiantClientAdmin(req.params.uid);
      if (!uid) {
        return res.status(400).json({
          error: "Identifiant client invalide",
        });
      }

      if (!db) {
        return res.status(503).json({
          error: "Base de données Firestore indisponible",
        });
      }

      if (!adminAuth) {
        return res.status(503).json({
          error: "Firebase Authentication indisponible",
        });
      }

      let user;
      try {
        user = await adminAuth.getUser(uid);
      } catch (error) {
        if (estErreurAuthIntrouvable(error)) {
          return res.status(404).json({
            error: "Utilisateur introuvable",
          });
        }
        console.error("Erreur lecture Auth utilisateur:", error);
        return res.status(500).json({
          error: "Impossible de récupérer l'utilisateur",
        });
      }

      let profileDoc;
      try {
        profileDoc = await db.collection("users").doc(uid).get();
      } catch (error) {
        console.error("Erreur lecture profil Firestore:", uid, error);
        return res.status(500).json({
          error: "Impossible de récupérer l'utilisateur",
        });
      }

      return res.json({
        success: true,
        user: formaterUtilisateurFiche(user, profileDoc),
      });
    } catch (error) {
      console.error("Erreur fiche utilisateur:", error);
      return res.status(500).json({
        error: "Impossible de récupérer l'utilisateur",
      });
    }
  });

  // 🔒 BLOQUER UN COMPTE CLIENT
  router.post("/admin/users/:uid/block", requireAdmin, async (req, res) => {
    try {
      const uid = req.params.uid;

      if (!uid || uid === req.adminUid) {
        return res.status(400).json({
          error: "Action impossible sur ce compte",
        });
      }

      const user = await adminAuth.getUser(uid);

      if (
        uid === "RjXNXKxqjUfOdzeR5rD1pvFYLkL2" ||
        user.customClaims?.admin === true
      ) {
        return res.status(403).json({
          error: "Action impossible sur un compte administrateur",
        });
      }

      await adminAuth.updateUser(uid, {
        disabled: true,
      });

      await adminAuth.revokeRefreshTokens(uid);
      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "block_user",
        targetId: uid,
        before: { disabled: user.disabled },
        after: { disabled: true },
      });

      console.log("🔒 Compte client bloqué:", uid);

      return res.json({
        success: true,
        message: "Compte bloqué avec succès",
        uid,
      });
    } catch (error) {
      console.error("Erreur blocage utilisateur:", error);

      return res.status(error.code === "auth/user-not-found" ? 404 : 500).json({
        error: "Impossible de bloquer ce compte",
      });
    }
  });

  // 🔓 DÉBLOQUER UN COMPTE CLIENT
  router.post("/admin/users/:uid/unblock", requireAdmin, async (req, res) => {
    try {
      const uid = req.params.uid;

      if (!uid || uid === req.adminUid) {
        return res.status(400).json({
          error: "Action impossible sur ce compte",
        });
      }

      const user = await adminAuth.getUser(uid);

      if (
        uid === "RjXNXKxqjUfOdzeR5rD1pvFYLkL2" ||
        user.customClaims?.admin === true
      ) {
        return res.status(403).json({
          error: "Action impossible sur un compte administrateur",
        });
      }

      await adminAuth.updateUser(uid, {
        disabled: false,
      });
      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "unblock_user",
        targetId: uid,
        before: { disabled: user.disabled },
        after: { disabled: false },
      });

      console.log("🔓 Compte client débloqué:", uid);

      return res.json({
        success: true,
        message: "Compte débloqué avec succès",
        uid,
      });
    } catch (error) {
      console.error("Erreur déblocage utilisateur:", error);

      return res.status(error.code === "auth/user-not-found" ? 404 : 500).json({
        error: "Impossible de débloquer ce compte",
      });
    }
  });

  return router;
}

module.exports = { creerRouteurAdminUsers };
