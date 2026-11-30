package com.kiosk.settings

/**
 * Wie das Tablet die Karte nennt ("Kundenkarte", "Ausweis", "Badge" …), in der Admin-Oberfläche
 * einstellbar. Das Geschlecht bestimmt Artikel und Endungen: "Dieser Ausweis", "den eigenen Ausweis".
 * Die Formen müssen zu admin-web/src/components/TabletTextsCard.tsx passen (dort die Vorschau).
 */
data class CardWord(val term: String, val gender: Gender) {
    enum class Gender { F, M, N }

    private fun pick(f: String, m: String, n: String) = when (gender) {
        Gender.F -> f
        Gender.M -> m
        Gender.N -> n
    }

    /** der/die/das (Nominativ) */
    val nom get() = pick("die", "der", "das")
    /** den/die/das (Akkusativ) */
    val acc get() = pick("die", "den", "das")
    /** Diese/Diesen/Dieses (Akkusativ, Satzanfang: "Diesen Ausweis kennt das System noch nicht") */
    val diesAcc get() = pick("Diese", "Diesen", "Dieses")
    /** eine/einen/ein (Akkusativ) */
    val einAcc get() = pick("eine", "einen", "ein")
    /** deine/deinen/dein (Akkusativ) */
    val deinAcc get() = pick("deine", "deinen", "dein")
    /** deiner/deinem/deinem (Dativ) */
    val deinDat get() = pick("deiner", "deinem", "deinem")
    /** die eigene/den eigenen/das eigene (Akkusativ) */
    val eigenAcc get() = pick("die eigene", "den eigenen", "das eigene")
    /** eine fremde/einen fremden/ein fremdes (Akkusativ) */
    val fremdAcc get() = pick("eine fremde", "einen fremden", "ein fremdes")
    /** Die aufgelegte/Der aufgelegte/Das aufgelegte (Satzanfang) */
    val aufgelegt get() = pick("Die aufgelegte", "Der aufgelegte", "Das aufgelegte")

    companion object {
        const val DEFAULT_TERM = "Kundenkarte"
        const val DEFAULT_GENDER = "f"
        val DEFAULT = CardWord(DEFAULT_TERM, Gender.F)
        private val VALID = Regex("^\\p{L}[\\p{L} -]{1,29}$")

        /** Unbrauchbares vom Server (oder nie abgeglichen) ergibt den Standard "die Kundenkarte". */
        fun of(term: String?, gender: String?): CardWord {
            val t = term?.trim().orEmpty()
            val g = when (gender) {
                "f" -> Gender.F
                "m" -> Gender.M
                "n" -> Gender.N
                else -> null
            }
            return if (g != null && VALID.matches(t)) CardWord(t, g) else DEFAULT
        }
    }
}
