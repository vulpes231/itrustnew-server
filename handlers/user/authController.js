const authService = require("../../services/user/authService");
const queueService = require("../../services/queueService");
const { verifyTurnstile } = require("../../utils/verifyTurnstile");

const registerUser = async (req, res, next) => {
  if (!req.body) {
    return res.status(400).json({
      message: "Bad request!",
    });
  }

  console.log("re-body:", req.body);

  const { email, turnstileToken, website, ...userData } = req.body;

  if (website) {
    return res.status(400).json({
      message: "Invalid request.",
    });
  }

  if (!email) {
    return res.status(400).json({
      message: "Email Required!",
    });
  }

  try {
    const isHuman = await verifyTurnstile(turnstileToken, req.ip);

    if (!isHuman) {
      return res.status(400).json({
        message: "Turnstile Verification failed. Please try again.",
      });
    }

    const { accessToken, refreshToken } = await authService.registerService({
      ...userData,
      email,
    });

    await queueService.sendToQueue("email_queue", {
      type: "VERIFICATION_EMAIL",
      to: email,
      subject: "Verify Your Email Address - Itrust Investment",
    });

    res.cookie("jwt", refreshToken, {
      httpOnly: true,
      secure: true,
      maxAge: 1000 * 60 * 60 * 30,
    });

    res.status(201).json({
      message: `Account created successfully.`,
      success: true,
      data: null,
      token: accessToken,
    });
  } catch (error) {
    next(error);
  }
};

const finishRegistration = async (req, res, next) => {
  if (!req.body) return res.status(400).json({ message: "Bad request!" });
  const userId = req.user.userId;

  try {
    const userData = req.body;

    const { userInfo } = await authService.completeRegister(userData, userId);

    res.status(200).json({
      message: `Account updated successfully.`,
      success: true,
      data: userInfo,
    });
  } catch (error) {
    next(error);
  }
};

const loginUser = async (req, res, next) => {
  if (!req.body) {
    return res.status(400).json({ message: "Bad request!" });
  }

  try {
    const { rememberMe = false, ...loginData } = req.body;

    const { accessToken, refreshToken, userInfo } =
      await authService.loginService(loginData);

    if (userInfo.accountStatus.twoFaActivated) {
      return res.status(200).json({
        message: "Verify login.",
        token: accessToken,
        data: userInfo,
        success: true,
      });
    }

    res.cookie("jwt", refreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: "none", // If frontend and backend are cross-origin
      maxAge: rememberMe ? 15 * 60 * 60 * 1000 : undefined,
      path: "/",
    });

    return res.status(200).json({
      message: "Login successfully.",
      token: accessToken,
      data: userInfo,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const logoutUser = async (req, res, next) => {
  const userId = req.user.userId;

  try {
    await authService.logoutService(userId);

    res.clearCookie("jwt", {
      httpOnly: true,
      secure: true,
      sameSite: "none", // Match the cookie creation options
      path: "/",
    });

    return res.status(200).json({
      message: "Logout successful.",
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { registerUser, loginUser, logoutUser, finishRegistration };
