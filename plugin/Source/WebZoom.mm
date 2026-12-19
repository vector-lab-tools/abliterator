// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

#include "WebZoom.h"

#import <WebKit/WebKit.h>

namespace abliterator
{

static WKWebView* findWebView (NSView* view)
{
    if ([view isKindOfClass: [WKWebView class]])
        return (WKWebView*) view;

    for (NSView* child in [view subviews])
        if (auto* found = findWebView (child))
            return found;

    return nil;
}

bool setWebViewZoom (juce::Component& inside, double zoom)
{
    auto* peer = inside.getPeer();

    if (peer == nullptr)
        return false;

    auto* web = findWebView ((NSView*) peer->getNativeHandle());

    if (web == nil)
        return false;

    if (@available (macOS 11.0, *))
        web.pageZoom = (CGFloat) zoom;

    return true;
}

} // namespace abliterator
