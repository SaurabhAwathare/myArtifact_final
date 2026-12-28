package com.saurabh.artifact.repository

import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class NameCorpusRepository(
    private val corpus: Set<String>
) {
    @Inject
    constructor() : this(emptySet())

    fun contains(token: String): Boolean {
        return corpus.contains(token.lowercase(Locale.ROOT))
    }
}
