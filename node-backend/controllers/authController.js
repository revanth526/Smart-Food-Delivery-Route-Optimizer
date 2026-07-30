const User = require('../models/User');
const Otp = require('../models/Otp');
const { generateOTP, hashOTP } = require('../services/otpService');
const { sendOTP } = require('../services/smsService');
const { generateToken } = require('../utils/jwt');
const supabase = require('../supabase');
const mongoose = require('mongoose');

// Simple in-memory fallback cache when MongoDB Atlas connection is offline/blocked
const memoryOtps = [];

/**
 * Shared helper to register/login users using Supabase and issue JWT tokens
 */
const proceedWithUserSession = async (cleanPhone, res) => {
  let user = null;
  try {
    const { data: existingUser, error: userError } = await supabase
      .from('users')
      .select('*')
      .eq('phone', cleanPhone)
      .maybeSingle();

    if (!userError) {
      user = existingUser;
    }
  } catch (e) {
    console.warn('Supabase query warning:', e.message);
  }

  if (!user) {
    const defaultName = `Customer-${cleanPhone.substring(cleanPhone.length - 4)}`;
    try {
      const { data: insertedUser, error: insertError } = await supabase
        .from('users')
        .insert({
          phone: cleanPhone,
          name: defaultName,
          role: 'customer'
        })
        .select()
        .single();

      if (insertError) {
        console.warn('Supabase user creation error, using local fallback:', insertError.message);
        user = {
          id: 'mock-sb-' + Date.now(),
          phone: cleanPhone,
          name: defaultName,
          role: 'customer'
        };
      } else {
        user = insertedUser;
      }
    } catch (e) {
      user = {
        id: 'mock-sb-' + Date.now(),
        phone: cleanPhone,
        name: defaultName,
        role: 'customer'
      };
    }
  }

  // Generate JWT token
  const token = generateToken({ id: user.id || user._id, role: user.role || 'customer' });

  return res.status(200).json({
    success: true,
    message: 'Verification successful.',
    token,
    user: {
      id: user.id || user._id,
      phone: user.phone,
      name: user.name,
      role: user.role || 'customer'
    }
  });
};

/**
 * Shared helper to verify an OTP from the memory cache
 */
const verifyMemoryOtp = async (cleanPhone, cleanOtp, res) => {
  const idx = memoryOtps.findIndex(x => x.phone === cleanPhone);
  if (idx === -1) {
    return res.status(400).json({ success: false, message: 'OTP code has expired or is invalid.' });
  }

  const record = memoryOtps[idx];
  if (record.attempts >= 5) {
    memoryOtps.splice(idx, 1);
    return res.status(400).json({
      success: false,
      message: 'Maximum OTP verification attempts exceeded. Please request a new OTP.'
    });
  }

  record.attempts += 1;

  const inputHash = hashOTP(cleanOtp);
  if (inputHash !== record.otpHash) {
    return res.status(400).json({ success: false, message: 'Invalid OTP code. Please try again.' });
  }

  // Valid OTP: delete from memory cache
  memoryOtps.splice(idx, 1);
  return proceedWithUserSession(cleanPhone, res);
};

/**
 * Handles generating and sending a 6-digit OTP to a customer
 */
const sendOtp = async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone || phone.trim().length < 10) {
      return res.status(400).json({ success: false, message: 'Valid phone number is required.' });
    }

    const cleanPhone = phone.trim();

    // Check if MongoDB connection state is active
    const isDbConnected = mongoose.connection.readyState === 1;

    if (isDbConnected) {
      try {
        // Check if an OTP record already exists for this phone number in MongoDB
        const existingOtp = await Otp.findOne({ phone: cleanPhone });
        if (existingOtp) {
          const timeElapsed = (Date.now() - existingOtp.lastSentAt.getTime()) / 1000;
          if (timeElapsed < 60) {
            return res.status(429).json({
              success: false,
              message: `Please wait ${Math.ceil(60 - timeElapsed)} seconds before requesting a new OTP.`
            });
          }
        }

        // Generate secure random 6-digit OTP
        const rawOtp = generateOTP();
        const hashed = hashOTP(rawOtp);
        const expiration = new Date(Date.now() + 5 * 60 * 1000);

        if (existingOtp) {
          existingOtp.otp = rawOtp;
          existingOtp.otpHash = hashed;
          existingOtp.expiresAt = expiration;
          existingOtp.attempts = 0;
          existingOtp.lastSentAt = new Date();
          await existingOtp.save();
        } else {
          await Otp.create({
            phone: cleanPhone,
            otp: rawOtp,
            otpHash: hashed,
            expiresAt: expiration,
            attempts: 0,
            lastSentAt: new Date()
          });
        }

        console.log(`\n==================================================`);
        console.log(`🔑 [SECURITY LOG] Secure OTP generated for ${cleanPhone}: ${rawOtp}`);
        console.log(`==================================================\n`);

        await sendOTP(cleanPhone, rawOtp);

        return res.status(200).json({
          success: true,
          message: 'OTP sent successfully.',
          otp: rawOtp
        });
      } catch (dbError) {
        console.warn('⚠️ MongoDB Atlas operation failed, falling back to local memory cache:', dbError.message);
      }
    }

    // In-Memory Fallback: runs if Mongo is offline or throws write errors (e.g. Atlas whitelist block)
    const rawOtp = generateOTP();
    const hashed = hashOTP(rawOtp);
    const expiration = new Date(Date.now() + 5 * 60 * 1000);

    const entry = {
      phone: cleanPhone,
      otp: rawOtp,
      otpHash: hashed,
      expiresAt: expiration,
      attempts: 0,
      lastSentAt: new Date()
    };

    const idx = memoryOtps.findIndex(x => x.phone === cleanPhone);
    if (idx !== -1) {
      memoryOtps[idx] = entry;
    } else {
      memoryOtps.push(entry);
    }

    console.log(`\n==================================================`);
    console.log(`🔑 [SANDBOX MOCK OTP] Generated for ${cleanPhone} (Memory Cache): ${rawOtp}`);
    console.log(`==================================================\n`);

    await sendOTP(cleanPhone, rawOtp);

    return res.status(200).json({
      success: true,
      message: 'OTP generated successfully (Sandbox Memory Mock).',
      otp: rawOtp
    });

  } catch (err) {
    console.error('Send OTP Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error processing OTP.' });
  }
};

/**
 * Handles verifying the OTP code submitted by a customer
 */
const verifyOtp = async (req, res) => {
  try {
    const { phone, otp } = req.body;
    if (!phone || !otp) {
      return res.status(400).json({ success: false, message: 'Phone number and verification OTP are required.' });
    }

    const cleanPhone = phone.trim();
    const cleanOtp = otp.trim();

    // Check if MongoDB is active
    const isDbConnected = mongoose.connection.readyState === 1;

    if (isDbConnected) {
      try {
        const otpRecord = await Otp.findOne({ phone: cleanPhone });
        if (otpRecord) {
          // Limit verification attempts to 5
          if (otpRecord.attempts >= 5) {
            await Otp.deleteOne({ _id: otpRecord._id });
            return res.status(400).json({
              success: false,
              message: 'Maximum OTP verification attempts exceeded. Please request a new OTP.'
            });
          }

          otpRecord.attempts += 1;
          await otpRecord.save();

          const inputHash = hashOTP(cleanOtp);
          if (inputHash !== otpRecord.otpHash) {
            return res.status(400).json({ success: false, message: 'Invalid OTP code. Please try again.' });
          }

          await Otp.deleteOne({ _id: otpRecord._id });
          return proceedWithUserSession(cleanPhone, res);
        }
      } catch (dbError) {
        console.warn('⚠️ MongoDB Atlas verification failed, checking memory cache fallback:', dbError.message);
      }
    }

    // fallback to memory verify
    return verifyMemoryOtp(cleanPhone, cleanOtp, res);

  } catch (err) {
    console.error('Verify OTP Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error verifying OTP.' });
  }
};

/**
 * Retrieves all active OTP records (phone and creation timestamp) for feed visualizers
 */
const getActiveOtps = async (req, res) => {
  try {
    let dbRecords = [];
    const isDbConnected = mongoose.connection.readyState === 1;
    if (isDbConnected) {
      try {
        dbRecords = await Otp.find({}, 'phone otp lastSentAt');
      } catch (dbErr) {
        console.warn('Failed to retrieve OTPs from database:', dbErr.message);
      }
    }

    const mappedDb = dbRecords.map(r => ({
      _id: r._id,
      phone: r.phone,
      otp: r.otp || '******',
      createdAt: r.lastSentAt
    }));

    const mappedMemory = memoryOtps.map((r, i) => ({
      _id: 'mock-otp-' + i,
      phone: r.phone,
      otp: r.otp || '******',
      createdAt: r.lastSentAt
    }));

    // Merge both database and memory active OTPs for unified feed display
    return res.status(200).json([...mappedMemory, ...mappedDb]);
  } catch (err) {
    return res.status(500).json([]);
  }
};

module.exports = {
  sendOtp,
  verifyOtp,
  getActiveOtps
};
