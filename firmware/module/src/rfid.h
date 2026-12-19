// PN5180 NFC reader: armed only while a linked sensor sees a train, held in reset otherwise.
#pragma once

namespace rfid {
void begin();
void poll();      // arms/disarms from detection state, reads and reports tags
bool present();
}
