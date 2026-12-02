const verifyService = require("../../services/user/verifyService");
const queueService = require("../../services/queueService");
const sharp = require("sharp");
const path = require("path");
const fs = require("fs").promises;
const { generateFileName, allowedMimeTypes } = require("../../utils/utils");
const User = require("../../models/User");
const changeMailService = require("../../services/user/changeMailService");
const ID_PUBLIC_STORAGE_PATH = "/storage/accounts";
const PROOF_PUBLIC_STORAGE_PATH = "/storage/proofs";
const ID_STORAGE_PATH = path.join(__dirname, "../../storage/accounts");

const submitDetails = async (req, res, next) => {
  const userId = req.user?.userId;
  const uploadedFiles = [];

  try {
    const reqData = req.body || {};
    const files = req.files || [];

    if (!userId) {
      return res.status(401).json({
        message: "Unauthorized!",
        success: false,
      });
    }

    if (!reqData.idType) {
      return res.status(400).json({
        message: "Identification type is required.",
        success: false,
      });
    }

    if (!files.length) {
      return res.status(400).json({
        message: "Main ID image is required.",
        success: false,
      });
    }

    const frontId = files[0];
    const backId = files[1];

    if (!allowedMimeTypes.includes(frontId.mimetype)) {
      return res.status(400).json({
        message: "Front ID must be an image.",
        success: false,
      });
    }

    if (backId && !allowedMimeTypes.includes(backId.mimetype)) {
      return res.status(400).json({
        message: "Back ID must be an image.",
        success: false,
      });
    }

    await fs.mkdir(ID_STORAGE_PATH, { recursive: true });

    const frontFileName = generateFileName(
      frontId.originalname,
      "front",
      userId,
    );

    const frontFilePath = path.join(ID_STORAGE_PATH, frontFileName);

    await sharp(frontId.buffer)
      .resize(800, 600, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toFile(frontFilePath);

    uploadedFiles.push(frontFilePath);

    const frontIdPath = `${ID_PUBLIC_STORAGE_PATH}/${frontFileName}`;

    let backIdPath = null;
    let backFileName = null;

    if (backId) {
      backFileName = generateFileName(backId.originalname, "back", userId);

      const backFilePath = path.join(ID_STORAGE_PATH, backFileName);

      await sharp(backId.buffer)
        .resize(800, 600, {
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: 80 })
        .toFile(backFilePath);

      uploadedFiles.push(backFilePath);

      backIdPath = `${ID_PUBLIC_STORAGE_PATH}/${backFileName}`;
    }

    const userData = {
      userId,
      idType: reqData.idType,
      frontId: frontIdPath,
      backId: backIdPath,
      frontIdName: frontFileName,
      backIdName: backFileName,
    };

    const result = await verifyService.submitVerification(userData);

    if (result.success) {
      try {
        await queueService.sendToQueue("email_queue", {
          type: "IDENTITY_UPLOAD_EMAIL",
          templateData: {
            username: result.user.personalInfo.username,
          },
        });
      } catch (queueError) {
        console.error(
          "Failed to queue identity verification email:",
          queueError,
        );
      }
    }

    return res.status(200).json({
      message: "Verification request pending.",
      data: {
        frontId: frontIdPath,
        backId: backIdPath,
      },
      success: true,
    });
  } catch (error) {
    // Remove uploaded files if verification submission failed
    await Promise.all(
      uploadedFiles.map(async (filePath) => {
        try {
          await fs.rm(filePath, { force: true });
        } catch (cleanupError) {
          console.error(
            `Failed to remove uploaded file ${filePath}:`,
            cleanupError.message,
          );
        }
      }),
    );

    next(error);
  }
};

const verifyAddress = async (req, res, next) => {
  const PROOF_STORAGE_PATH = path.join(__dirname, "../../storage/proofs");
  const userId = req.user.userId;

  try {
    const reqData = req.body;

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({
        message: "Proof of address image is required.",
        success: false,
      });
    }

    const proof = req.files[0];

    if (!allowedMimeTypes.includes(proof.mimetype)) {
      return res.status(400).json({
        message: "Proof of address must be an image.",
        success: false,
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        message: "User not found!",
        success: false,
      });
    }

    if (!user.contactInfo || user.contactInfo.status === "pending") {
      return res.status(400).json({
        message: "Verification in progress!",
        success: false,
      });
    }
    if (user.contactInfo.status === "verified") {
      return res.status(400).json({
        message: "Verification completed!",
        success: false,
      });
    }

    await fs.mkdir(PROOF_STORAGE_PATH, { recursive: true });

    const proofFilename = generateFileName(proof.originalname, "proof", userId);
    const proofFilePath = path.join(PROOF_STORAGE_PATH, proofFilename);

    await sharp(proof.buffer)
      .resize(800, 600, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toFile(proofFilePath);

    let imageUrl = `${PROOF_PUBLIC_STORAGE_PATH}/${proofFilename}`;

    const userData = {
      ...reqData,
      userId: userId,
      docPath: imageUrl,
    };

    const result = await verifyService.submitAddressProof(userData);
    if (result.success) {
      await queueService.sendToQueue("email_queue", {
        type: "POA_UPLOAD_EMAIL",
        templateData: {
          username: result.user.personalInfo.username, //personalInfo.username
        },
      });
    }

    res.status(200).json({
      message: "Address verification request pending.",
      data: null,
      success: true,
    });
  } catch (error) {
    console.log(error);
    await fs.unlink(proofFilePath);
    next(error);
  }
};

const verifyLoginCode = async (req, res, next) => {
  const { email, code } = req.body;
  try {
    const { refreshToken, accessToken, userInfo } =
      await verifyService.authUser({ email, code });
    res.cookie("jwt", refreshToken, {
      httpOnly: true,
      secure: true,
      maxAge: 1000 * 60 * 60 * 30,
    });
    res.status(200).json({
      message: "Login authenticated",
      token: accessToken,
      data: userInfo,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const verifyEmailCode = async (req, res, next) => {
  const { code } = req.body;
  const userId = req.user.userId;
  try {
    const verifyData = { code, userId };
    const result = await verifyService.verifyMail(verifyData);

    if (result.success) {
      await queueService.sendToQueue("email_queue", {
        type: "WELCOME_EMAIL",
        to: result.user.contactInfo.email,
        templateData: {
          name: result.user.personalInfo.username,
        },
      });
    }

    res
      .status(200)
      .json({ message: "Email verified.", success: true, data: null });
  } catch (error) {
    next(error);
  }
};

const sendChangeOfEmailCode = async (req, res, next) => {
  const { email } = req.body;
  const userId = req.user.userId;

  try {
    const { oldEmail, newEmail } = await changeMailService.getMail(
      userId,
      email,
    );

    await queueService.sendToQueue("email_queue", {
      type: "CHANGE_OF_EMAIL_VERIFICATION",
      to: newEmail,
      templateData: {
        oldEmail,
        newEmail,
      },
    });

    res.status(200).json({
      message: "Verification code sent.",
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const verifyChangeOfEmailCode = async (req, res, next) => {
  const { code } = req.body;
  const userId = req.user.userId;
  try {
    const result = await changeMailService.verifyMail(userId, code);

    if (result.success) {
      await queueService.sendToQueue("email_queue", {
        type: "EMAIL_CHANGE_NOTIFICATION",
        to: result.user.contactInfo.email,
        templateData: {
          name: result.user.personalInfo.username,
        },
      });
    }

    res
      .status(200)
      .json({ message: "Email change success.", success: true, data: null });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  verifyLoginCode,
  sendChangeOfEmailCode,
  verifyChangeOfEmailCode,
  verifyEmailCode,
  submitDetails,
  verifyAddress,
};
