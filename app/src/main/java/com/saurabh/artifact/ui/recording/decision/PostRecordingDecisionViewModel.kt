package com.saurabh.artifact.ui.recording.decision

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import javax.inject.Inject

data class PostRecordingDecisionUiState(
    val errorMessage: String? = null,
    val showDiscardDialog: Boolean = false,
    val isDeleting: Boolean = false
)

sealed interface PostRecordingDecisionEvent {
    object DiscardSuccess : PostRecordingDecisionEvent
}

@HiltViewModel
class PostRecordingDecisionViewModel @Inject constructor() : ViewModel() {

    private val _uiState = MutableStateFlow(PostRecordingDecisionUiState())
    val uiState: StateFlow<PostRecordingDecisionUiState> = _uiState.asStateFlow()

    private val _events = MutableSharedFlow<PostRecordingDecisionEvent>()
    val events: SharedFlow<PostRecordingDecisionEvent> = _events.asSharedFlow()

    fun onDiscardClicked() {
        _uiState.value = _uiState.value.copy(showDiscardDialog = true)
    }

    fun onDismissDiscardDialog() {
        _uiState.value = _uiState.value.copy(showDiscardDialog = false)
    }

    fun onConfirmDiscard(draftId: String) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(isDeleting = true)
            _uiState.value = _uiState.value.copy(isDeleting = false, showDiscardDialog = false)
            _events.emit(PostRecordingDecisionEvent.DiscardSuccess)
        }
    }

    fun clearErrorMessage() {
        _uiState.value = _uiState.value.copy(errorMessage = null)
    }
}
