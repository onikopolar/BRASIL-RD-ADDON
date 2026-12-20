export class StreamStatusException extends Error {
    constructor(staticResponse, serviceStatus, progress, message) {
        super(message || `Stream status: ${staticResponse}`);
        this.name = 'StreamStatusException';
        this.staticResponse = staticResponse;
        this.serviceStatus = serviceStatus;
        this.progress = progress;
    }
}
export default StreamStatusException;
