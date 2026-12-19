// Train control module - pin map and compile-time defaults.
// Hardware: Adafruit ESP32-S3 Feather (5323/5885) on the train_control_module daughter board.
#pragma once
#include <Arduino.h>

#ifndef FW_VERSION
#define FW_VERSION "0.2.0-dev"   // release builds pass -DFW_VERSION from the git tag
#endif

// ---------- Pins (from train_control_module.kicad_sch) ----------
// PN5180 NFC reader (J6)
constexpr int PIN_NFC_NSS  = 18;   // A0
constexpr int PIN_NFC_BUSY = 17;   // A1
constexpr int PIN_NFC_RST  = 16;   // A2
constexpr int PIN_NFC_IRQ  = 15;   // A3 (not used by firmware yet)
// SPI uses the Feather defaults: SCK 36, MOSI 35, MISO 37

// IR detection (TCRT5000 on J1, J10, J11, J12)
constexpr int PIN_IR_PULSE = 14;   // A4 -> Q1 gate, all IR LEDs together
constexpr int PIN_IR_RX[4] = {8, 5, 6, 9};   // A5, D5, D6, D9 (ADC1, radio-safe)

// Servos (J8, J9) and their power switch (U3)
constexpr int PIN_SERVO[2]     = {38, 39};   // RX, TX
constexpr int PIN_SERVO_PWR_EN = 13;         // D13 (also lights the red onboard LED)

// Signal LED chains (J2, J5) via U2 level shifter
constexpr int PIN_CHAIN[2] = {11, 12};       // D11 = LED1_3V3, D12 = LED2_3V3

// 5 V boost (U1)
constexpr int PIN_BOOST_EN = 10;             // D10

// I2C (STEMMA QT): MAX17048 fuel gauge onboard, optional PCA9685 expansion
constexpr int PIN_SDA = 3;
constexpr int PIN_SCL = 4;

// BOOT button on the Feather: pressed at run time it tells the host "this is me" for pairing
constexpr int PIN_BUTTON = 0;
constexpr uint8_t PCA9685_ADDR = 0x40;

// Feather onboard NeoPixel (used for "ident")
constexpr int PIN_ONBOARD_PIXEL     = 33;
constexpr int PIN_ONBOARD_PIXEL_PWR = 21;

// ---------- Limits ----------
constexpr int MAX_IR       = 4;
constexpr int MAX_SITES    = 4;
constexpr int MAX_SERVOS   = 2 + 16;   // 2 onboard + 16 on a PCA9685
constexpr int MAX_CHAINS   = 2;
constexpr int MAX_PIXELS   = 16;       // per chain
constexpr int MSG_MAX      = 250;      // ESP-NOW v1 payload

// ---------- Default timings ----------
constexpr uint32_t HELLO_BROADCAST_MS = 2000;
constexpr uint32_t STATUS_MS          = 10000;
constexpr uint32_t BOOST_SETTLE_MS    = 5;
constexpr float    LOW_BATTERY_V      = 3.40f;
