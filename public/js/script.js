document.addEventListener('DOMContentLoaded', () => {
    // Get button elements
    const previousBtn = document.getElementById('previous-btn');
    const nextBtn = document.getElementById('next-btn');
    const rebootBtn = document.getElementById('reboot-btn');

    // Add click event listeners
    previousBtn.addEventListener('click', () => {
        sendCommand('previous');
    });

    nextBtn.addEventListener('click', () => {
        sendCommand('next');
    });

    // Add reboot button event listener
    rebootBtn.addEventListener('click', () => {
        sendRebootCommand();
    });

    // Function to send commands to the server
    async function sendCommand(action) {
        // Show loading state
        const button = action === 'next' ? nextBtn : previousBtn;
        const originalText = button.textContent;
        button.setAttribute('aria-busy', 'true');
        button.disabled = true;

        try {
            // Send request to the server
            const response = await fetch(`/api/wallpaper/${action}`);
            const data = await response.json();

            if (data.success) {
                // Show success feedback
                button.textContent = 'Success!';
                setTimeout(() => {
                    button.textContent = originalText;
                }, 1000);
            } else {
                // Show error feedback
                button.textContent = 'Error!';
                setTimeout(() => {
                    button.textContent = originalText;
                }, 1000);
            }
        } catch (error) {
            console.error('Error sending command:', error);
            // Show error feedback
            button.textContent = 'Error!';
            setTimeout(() => {
                button.textContent = originalText;
            }, 1000);
        } finally {
            // Reset button state
            button.removeAttribute('aria-busy');
            button.disabled = false;
        }
    }

    // Function to send reboot command
    async function sendRebootCommand() {
        // Show confirmation dialog
        const confirmed = confirm('Are you sure you want to reboot the computer? This will restart the remote system.');
        if (!confirmed) {
            return;
        }

        // Show loading state
        const originalText = rebootBtn.innerHTML;
        rebootBtn.setAttribute('aria-busy', 'true');
        rebootBtn.disabled = true;
        rebootBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Rebooting...';

        try {
            // Send reboot request to the server
            const response = await fetch('/api/reboot', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                }
            });
            const data = await response.json();

            if (data.success) {
                // Show success feedback
                rebootBtn.innerHTML = '<i class="fas fa-check"></i> Reboot Sent!';
                setTimeout(() => {
                    rebootBtn.innerHTML = originalText;
                }, 3000);
            } else {
                // Show error feedback
                rebootBtn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Error!';
                alert(`Reboot failed: ${data.message}`);
                setTimeout(() => {
                    rebootBtn.innerHTML = originalText;
                }, 2000);
            }
        } catch (error) {
            console.error('Error sending reboot command:', error);
            // Show error feedback
            rebootBtn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Error!';
            alert('Failed to send reboot command. Check console for details.');
            setTimeout(() => {
                rebootBtn.innerHTML = originalText;
            }, 2000);
        } finally {
            // Reset button state
            rebootBtn.removeAttribute('aria-busy');
            rebootBtn.disabled = false;
        }
    }

    // Function to send a TV command
    async function sendTvCommand(command) {
        try {
            const response = await fetch(`/api/tv/${command}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
            });
            return await response.json();
        } catch (error) {
            console.error(`Error sending TV command ${command}:`, error);
            throw error;
        }
    }

    // Function to show button feedback
    function showButtonFeedback(button, message = 'Sent!', duration = 1000) {
        const originalHTML = button.innerHTML;
        button.innerHTML = `<span>${message}</span>`;
        return new Promise(resolve => {
            setTimeout(() => {
                button.innerHTML = originalHTML;
                resolve();
            }, duration);
        });
    }


    // Batch TV commands (server-side batching)
    async function sendTvBatch(command, count, options = {}) {
        const body = { command, count, ...options };
        const response = await fetch('/api/tv/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        return await response.json();
    }

    // Open volume dialog and resolve with selected increment (5/10/15/20) or undefined if cancelled
    function openVolumeDialog(direction) {
        const dlg = document.getElementById('volume-dialog');
        if (!dlg) return Promise.resolve(undefined);
        return new Promise((resolve) => {
            const onClick = (e) => {
                const incBtn = e.target.closest('button[data-inc]');
                const closeBtn = e.target.closest('[data-close]');
                if (incBtn) {
                    const val = parseInt(incBtn.getAttribute('data-inc'), 10);
                    cleanup();
                    dlg.close();
                    resolve(val);
                } else if (closeBtn) {
                    cleanup();
                    dlg.close();
                    resolve(undefined);
                }
            };
            const cleanup = () => {
                dlg.removeEventListener('click', onClick);
                document.removeEventListener('keydown', onKeyDown);
            };
            const onKeyDown = (e) => {
                if (e.key === 'Escape') {
                    cleanup();
                    dlg.close();
                    resolve(undefined);
                }
            };
            dlg.addEventListener('click', onClick);
            document.addEventListener('keydown', onKeyDown);
            if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
        });
    }

    // Add event listeners for TV remote buttons
    const tvControls = document.querySelector('.tv-controls');
    if (tvControls) {
        tvControls.addEventListener('click', async (event) => {
            const button = event.target.closest('button[data-command]');
            if (!button) return;
            const command = button.dataset.command;

            // Volume buttons: show dialog with increment options, then batch-send
            if (command === 'Volup' || command === 'Voldown') {
                try {
                    const count = await openVolumeDialog(command);
                    if (!count) return; // cancelled
                    button.setAttribute('aria-busy', 'true');
                    button.disabled = true;
                    // Increase default concurrency; server will clamp if needed
                    const data = await sendTvBatch(command, count, { mode: 'parallel', concurrency: 8 });
                    if (!data.success) {
                        alert(`Error sending volume commands: ${data.message || 'Unknown error'}`);
                    } else {
                        await showButtonFeedback(button, `Sent ${count}`);
                    }
                } catch (e) {
                    console.error('Volume batch error:', e);
                    alert('Error sending volume commands. See console for details.');
                } finally {
                    button.removeAttribute('aria-busy');
                    button.disabled = false;
                }
                return;
            }

            // Non-volume buttons: keep existing behavior
            button.setAttribute('aria-busy', 'true');
            button.disabled = true;
            try {
                if (command === 'Photos') {
                    const originalHTML = button.innerHTML;
                    button.innerHTML = '<span>Home...</span>';
                    await sendTvCommand('Home');
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    button.innerHTML = '<span>Down...</span>';
                    await sendTvCommand('Down');
                    await new Promise(resolve => setTimeout(resolve, 500));
                    button.innerHTML = '<span>Down...</span>';
                    await sendTvCommand('Down');
                    await new Promise(resolve => setTimeout(resolve, 500));
                    button.innerHTML = '<span>Enter...</span>';
                    await sendTvCommand('Enter');
                    button.innerHTML = '<span>Done!</span>';
                    setTimeout(() => { button.innerHTML = originalHTML; }, 1000);
                } else {
                    const data = await sendTvCommand(command);
                    if (data.success) {
                        await showButtonFeedback(button);
                    } else {
                        alert(`Error sending command: ${data.message}`);
                    }
                }
            } catch (error) {
                console.error('Error sending TV command:', error);
                alert('Error sending TV command. See console for details.');
            } finally {
                button.removeAttribute('aria-busy');
                button.disabled = false;
            }
        });
    }
});
