package com.saurabh.artifact.ui.profile

import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.google.firebase.firestore.DocumentSnapshot
import com.saurabh.artifact.model.User
import com.saurabh.artifact.repository.UserRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import javax.inject.Inject

data class ResonanceListUiState(
    val users: List<User> = emptyList(),
    val resonatingWithIds: Set<String> = emptySet(),
    val isLoading: Boolean = false,
    val isRefreshing: Boolean = false,
    val error: String? = null,
    val title: String = ""
)

@OptIn(ExperimentalCoroutinesApi::class, UnstableApi::class)
@HiltViewModel
class ResonanceListViewModel @Inject constructor(
    private val userRepository: UserRepository,
    private val authRepository: com.saurabh.artifact.repository.AuthRepository,
    private val profileInteractionUseCase: com.saurabh.artifact.domain.profile.ProfileInteractionUseCase,
    savedStateHandle: SavedStateHandle,
    private val sessionScopeManager: com.saurabh.artifact.security.SessionScopeManager = com.saurabh.artifact.security.SessionScopeManager()
) : ViewModel() {

    val currentUserId: String? get() = authRepository.currentUser.value?.uid

    private val userId: String? = savedStateHandle.get<String>("userId")
    private val type: String? = savedStateHandle.get<String>("type")
    private val artifactId: String? = savedStateHandle.get<String>("artifactId")
    private val isOwner: Boolean = savedStateHandle.get<Boolean>("isOwner") ?: false
    private val title: String = savedStateHandle.get<String>("title") ?: "Resonators"

    private val _uiState = MutableStateFlow(ResonanceListUiState(title = title))
    val uiState: StateFlow<ResonanceListUiState> = _uiState.asStateFlow()

    private var lastVisible: Any? = null
    private var isLastPage = false

    init {
        viewModelScope.launch {
            authRepository.currentUser
                .flatMapLatest { user ->
                    if (user != null) {
                        userRepository.observeResonatingWithIds(user.uid)
                            .catch { e ->
                                _uiState.update { it.copy(error = e.message ?: "Sync error") }
                            }
                    } else {
                        flowOf(emptySet())
                    }
                }
                .collect { ids ->
                    _uiState.update { it.copy(resonatingWithIds = ids) }
                }
        }
        loadUsers()
    }

    fun toggleResonance(targetUserId: String) {
        val currentUserId = authRepository.currentUser.value?.uid ?: return
        if (currentUserId == targetUserId) return

        val wasResonating = _uiState.value.resonatingWithIds.contains(targetUserId)

        viewModelScope.launch {
            profileInteractionUseCase.toggleResonance(currentUserId, targetUserId, wasResonating)
        }
    }

    fun loadUsers(refresh: Boolean = false) {
        if (artifactId.isNullOrBlank() && (userId.isNullOrBlank() || type.isNullOrBlank())) return
        
        if (refresh) {
            lastVisible = null
            isLastPage = false
        }
        
        if (isLastPage) return
        if (_uiState.value.isLoading && !refresh) return
        if (_uiState.value.isRefreshing) return

        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(
                isLoading = !refresh,
                isRefreshing = refresh
            )

            val result = if (!artifactId.isNullOrBlank()) {
                userRepository.getArtifactResonators(artifactId, isOwner = isOwner, limit = 20, lastVisible = lastVisible as? DocumentSnapshot)
            } else {
                userRepository.getResonanceUsers(userId!!, type!!, limit = 20, lastVisible = lastVisible)
            }

            result.onSuccess { (newUsers, nextLastVisible) ->
                    lastVisible = nextLastVisible
                    isLastPage = nextLastVisible == null

                    val ignoredIds = try { userRepository.observeIgnoredUsers().first() } catch (_: Exception) { emptySet() }
                    val filteredUsers = newUsers.filter { !ignoredIds.contains(it.id) && !ignoredIds.contains(it.anonymousId) }
                    
                    _uiState.value = _uiState.value.copy(
                        users = if (refresh) filteredUsers else _uiState.value.users + filteredUsers,
                        isLoading = false,
                        isRefreshing = false,
                        error = null
                    )
                }
                .onFailure { e ->
                    _uiState.value = _uiState.value.copy(
                        isLoading = false,
                        isRefreshing = false,
                        error = e.message ?: "Could not find any presences"
                    )
                }
        }
    }
}
