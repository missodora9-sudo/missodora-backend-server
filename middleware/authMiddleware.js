function creerMiddlewaresAuth({
  adminAuth,
  getModuleSessionsInvitees,
  lireClaimsAuthGeneration,
}) {
  // =====================================================
  // 🔐 PROTECTION DES ROUTES ADMINISTRATEUR
  // =====================================================

  const requireAdmin = async (req, res, next) => {
    try {
      if (!adminAuth) {
        return res.status(503).json({
          error: "Firebase Authentication indisponible",
        });
      }

      const authorization = req.headers.authorization || "";
      const token = authorization.replace(/^Bearer\s+/i, "");

      if (!token || token === authorization) {
        return res.status(401).json({
          error: "Authentification requise",
        });
      }

      const decodedToken = await adminAuth.verifyIdToken(token, true);

      if (decodedToken.admin !== true) {
        return res.status(403).json({
          error: "Accès administrateur refusé",
        });
      }

      req.adminUid = decodedToken.uid;
      next();
    } catch (error) {
      console.error("Erreur authentification admin:", error.message);

      return res.status(401).json({
        error: "Jeton invalide ou expiré",
      });
    }
  };

  // =====================================================
  // 🔐 PROTECTION DES ROUTES CLIENTS CONNECTÉS
  // =====================================================

  const requireUser = async (req, res, next) => {
    try {
      if (!adminAuth) {
        return res.status(503).json({
          error: "Firebase Authentication indisponible",
        });
      }

      const authorization = req.headers.authorization || "";
      const token = authorization.replace(/^Bearer\s+/i, "");

      if (!token || token === authorization) {
        return res.status(401).json({
          error: "Authentification requise",
        });
      }

      const decodedToken = await adminAuth.verifyIdToken(token, true);

      req.uid = decodedToken.uid;

      // Date de la dernière authentification réelle du client
      req.authTime = Number(decodedToken.auth_time || 0);

      // Fournisseur utilisé pour l'authentification
      req.authProvider = decodedToken.firebase?.sign_in_provider || null;

      // Claims du jeton présenté. Ne jamais les remplacer par getUser().customClaims.
      req.claims = decodedToken;
      req.missodoraGeneration =
        typeof decodedToken.missodoraGeneration === "string"
          ? decodedToken.missodoraGeneration
          : "";
      req.missodoraIncarnation =
        typeof decodedToken.missodoraIncarnation === "string"
          ? decodedToken.missodoraIncarnation
          : "";

      next();
    } catch (error) {
      console.error("Erreur authentification client:", error.message);

      return res.status(401).json({
        error: "Authentification invalide",
      });
    }
  };

  // =====================================================
  // 🔐 CONTRÔLE DE GÉNÉRATION ACTIVE
  // =====================================================

  const requireGenerationActive = async (req, res, next) => {
    try {
      const moduleSessionsInvitees = getModuleSessionsInvitees();
      if (!adminAuth || !moduleSessionsInvitees) {
        return res.status(503).json({ error: "GENERATION_INDISPONIBLE" });
      }

      const generationJeton = String(req.missodoraGeneration || "");
      const incarnationJeton = String(req.missodoraIncarnation || "");
      const formatPreuve = /^[a-f0-9]{64}$/;

      if (
        !formatPreuve.test(generationJeton) ||
        !formatPreuve.test(incarnationJeton)
      ) {
        return res
          .status(403)
          .json({ error: "PREUVE_GENERATION_ABSENTE_OU_INVALIDE" });
      }

      if (req.claims && req.claims.missodoraSuppression) {
        return res.status(403).json({ error: "COMPTE_EN_SUPPRESSION" });
      }

      const [claimsAuth, generationActive] = await Promise.all([
        lireClaimsAuthGeneration(req.uid),
        moduleSessionsInvitees.lireGenerationActive(req.uid),
      ]);

      if (claimsAuth.claims && claimsAuth.claims.missodoraSuppression) {
        return res.status(403).json({ error: "COMPTE_EN_SUPPRESSION" });
      }

      if (!generationActive) {
        return res.status(403).json({ error: "GENERATION_ABSENTE" });
      }

      if (generationActive.etat !== "active") {
        return res.status(403).json({ error: "GENERATION_NON_ACTIVE" });
      }

      if (generationActive.claimEcrit !== true) {
        return res.status(403).json({ error: "CLAIM_GENERATION_NON_CONFIRME" });
      }

      if (
        !formatPreuve.test(String(claimsAuth.generation || "")) ||
        !formatPreuve.test(String(claimsAuth.incarnation || "")) ||
        !formatPreuve.test(String(generationActive.generation || "")) ||
        !formatPreuve.test(String(generationActive.incarnation || ""))
      ) {
        return res.status(403).json({ error: "PREUVE_IDENTITE_INVALIDE" });
      }

      if (
        generationJeton !== claimsAuth.generation ||
        incarnationJeton !== claimsAuth.incarnation ||
        claimsAuth.generation !== generationActive.generation ||
        claimsAuth.incarnation !== generationActive.incarnation
      ) {
        return res.status(403).json({ error: "IDENTITE_GENERATION_INCOHERENTE" });
      }

      if (
        !claimsAuth.creationTime ||
        claimsAuth.creationTime !== generationActive.creationTime
      ) {
        return res.status(403).json({ error: "CREATION_TIME_INCOHERENT" });
      }

      return next();
    } catch (error) {
      console.error("Erreur contrôle génération active:", error.message);
      return res.status(503).json({ error: "CONTROLE_GENERATION_INDISPONIBLE" });
    }
  };

  return {
    requireAdmin,
    requireUser,
    requireGenerationActive,
  };
}

module.exports = {
  creerMiddlewaresAuth,
};
