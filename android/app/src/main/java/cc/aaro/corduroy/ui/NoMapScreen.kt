package cc.aaro.corduroy.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.aaro.corduroy.core.StopReason
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.tracker.StatusHub

/**
 * In place of the map while it can't be fetched ([cc.aaro.corduroy.core.PageLoad]).
 * The day records without the map, so it says whether it is, and Start works
 * from here. It goes away by itself.
 */
@Composable
fun NoMapScreen(prefs: Prefs, onStart: (anyway: Boolean) -> Unit) {
    val session by StatusHub.session.collectAsState()
    val starting by StatusHub.starting.collectAsState()
    val refusal by StatusHub.refusal.collectAsState()
    val message by StatusHub.message.collectAsState()
    val s = session
    // A tracker that can't record has its own notification: nothing said here then.
    val doing = when {
        s == null || s.fault != null -> null
        s.state == TrackerState.RIDING || s.state == TrackerState.PAUSED -> "Hesh is still recording your day."
        s.state == TrackerState.WAITING -> "Recording begins when you reach a mountain."
        else -> null
    }
    val canStart = prefs.joined && !prefs.needsJoin && s?.state?.running != true
    Box(
        Modifier.fillMaxSize().blockTouches().background(Color(0xFFF4F5F7)).padding(horizontal = 24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterHorizontally) {
            Text("Can't load the map", color = Color(0xFF1B1F26), fontSize = 22.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            Line("It opens by itself as soon as it can.")
            doing?.let { Line(it) }
            if (canStart) {
                if (refusal != null) message?.let { Line(it) }
                val anyway = refusal?.reason == StopReason.LOW_BATTERY
                Box(
                    Modifier
                        .padding(top = 16.dp)
                        .fillMaxWidth()
                        .height(54.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(Color(0xFF16833D))
                        .clickable(enabled = !starting, role = Role.Button) { onStart(anyway) },
                    contentAlignment = Alignment.Center,
                ) {
                    val label = if (starting) "Starting" else if (anyway) "Start anyway" else "Start skiing"
                    Text(label, color = Color.White, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

@Composable
private fun Line(text: String) =
    Text(text, color = Color(0xFF3B424D), fontSize = 16.sp, lineHeight = 22.sp, textAlign = TextAlign.Center)
