// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// The page's zoom in the plugin's window, set on the web view itself (WKWebView's pageZoom, as
// Safari's View > Zoom), so the page lays itself out again at the new size, its viewport units
// included.

#pragma once

#include <juce_gui_basics/juce_gui_basics.h>

namespace abliterator
{

// Finds the web view in the window of `inside` and sets its zoom (1.0 is 100%). Returns false
// when there is no web view yet (the window is not on screen), so the caller can try again.
bool setWebViewZoom (juce::Component& inside, double zoom);

} // namespace abliterator
