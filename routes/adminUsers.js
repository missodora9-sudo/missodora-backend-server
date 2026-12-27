const express = require("express");

function creerRouteurAdminUsers({ db, adminAuth, requireAdmin, logAdminAction }) {
  const router = express.Router();

  // =====================================================
  // 👑 ESPACE ADMINISTRATEUR
  // =====================================================

  // 📋 LISTE DES UTILISATEURS
  router.get("/admin/users", requireAdmin, async (req, res) => {
    try {
      // Vérifier Firestore avant de récupérer les utilisateurs
      if (!db) {
        return res.status(503).json({
          error: "Base de données Firestore indisponible",
        });
      }

      const pageToken = req.query.pageToken || undefined;

      const result = await adminAuth.listUsers(1000, pageToken);

      // Récupérer également les profils Firestore
      const users = await Promise.all(
        result.users.map(async (user) => {
          let profileData = {};

          try {
            const profileDoc = await db.collection("users").doc(user.uid).get();

            if (profileDoc.exists) {
              profileData = profileDoc.data();
            }
          } catch (profileError) {
            console.error(
              "Erreur lecture profil Firestore:",
              user.uid,
              profileError.message,
            );
          }

          const contactEmail = String(profileData.email || "")
            .trim()
            .toLowerCase();

          const verifiedContactEmail = String(
            profileData.verifiedContactEmail || "",
          )
            .trim()
            .toLowerCase();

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
              contactEmail !== "" &&
              contactEmail === verifiedContactEmail,

            contactEmail: profileData.email || null,
            verifiedContactEmail: profileData.verifiedContactEmail || null,
            emailContactVerifiedAt: profileData.emailContactVerifiedAt || null,

            creationTime: user.metadata.creationTime,
            lastSignInTime: user.metadata.lastSignInTime,
            isAdmin: user.customClaims?.admin === true,
          };
        }),
      );

      return res.json({
        success: true,
        users,
        nextPageToken: result.pageToken || null,
      });
    } catch (error) {
      console.error("Erreur liste utilisateurs:", error);

      return res.status(500).json({
        error: "Impossible de récupérer les utilisateurs",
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
