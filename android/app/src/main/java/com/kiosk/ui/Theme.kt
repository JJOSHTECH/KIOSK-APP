package com.kiosk.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

// Dunkles Schema nach dem Kiosk-Symbol (Petrol, Rot, Gelb, Creme), wie Kundenseite und Verwaltung.
private val colors = darkColorScheme(
    primary = Color(0xFFE5584A),
    onPrimary = Color.White,
    primaryContainer = Color(0xFF155A55),
    onPrimaryContainer = Color(0xFFFFF6E5),
    secondary = Color(0xFFF2B741),
    onSecondary = Color(0xFF0A3532),
    secondaryContainer = Color(0xFF155A55),
    onSecondaryContainer = Color(0xFFFFF6E5),
    background = Color(0xFF0A3532),
    onBackground = Color(0xFFFFF6E5),
    surface = Color(0xFF0F4743),
    onSurface = Color(0xFFFFF6E5),
    surfaceVariant = Color(0xFF155A55),
    onSurfaceVariant = Color(0xFFA9C7C2),
    surfaceContainerHighest = Color(0xFF155A55),
    outline = Color(0xFF4F8F89),
    error = Color(0xFFFF8A7E),
)

@Composable
fun KioskTheme(content: @Composable () -> Unit) = MaterialTheme(colorScheme = colors, content = content)
